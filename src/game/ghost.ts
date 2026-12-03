import { FIXED_DT, type PhysicsVec3, type TransmissionMode, type VehicleControls } from '../physics';

/** Magic 4-byte signature `"OG2G"` for OpenGT2 deterministic ghost recordings. */
export const GHOST_BINARY_MAGIC = 0x4732474f; // 'O' 'G' '2' 'G' LE
export const GHOST_FORMAT_VERSION = 1;
export const GHOST_FIXED_DT = FIXED_DT;
/** Upper safety bound: 1 hour at 120 Hz (`432,000` ticks) to guard against malformed payloads. */
export const GHOST_MAX_TICKS = 120 * 3600;
/** Upper safety bound for decoded metadata JSON (16 KiB). */
const GHOST_MAX_META_BYTES = 16 * 1024;
/** Default deterministic RNG/replay seed when caller does not supply one. */
export const DEFAULT_GHOST_SEED = 0x4f475432; // 'OGT2'

export type GhostFormatErrorCode =
  | 'InvalidMagic'
  | 'UnsupportedVersion'
  | 'TruncatedData'
  | 'CorruptMetadata'
  | 'CorruptStream'
  | 'TickCountMismatch';

export class GhostFormatError extends Error {
  public readonly code: GhostFormatErrorCode;

  public constructor(code: GhostFormatErrorCode, message: string) {
    super(message);
    this.name = 'GhostFormatError';
    this.code = code;
  }
}

export interface GhostSpawnPose {
  readonly position: PhysicsVec3;
  readonly yawRad: number;
}

/**
 * Single run-length encoded control span (`count` identical consecutive fixed-dt ticks).
 */
export interface GhostControlRun {
  readonly count: number;
  readonly throttle: number;
  readonly brake: number;
  readonly handbrake: number;
  readonly steer: number;
  readonly shiftUp: boolean;
  readonly shiftDown: boolean;
}

export interface GhostRecordingMetadata {
  readonly version: number;
  readonly volFingerprint: string;
  readonly trackId: string;
  readonly carId: number;
  readonly bodyCode: string;
  readonly paintIndex: number;
  readonly transmissionMode: TransmissionMode;
  readonly absEnabled: boolean;
  readonly spawnPose: GhostSpawnPose;
  readonly seed: number;
  readonly fixedDt: number;
  readonly bestLapTimeSec: number | null;
  readonly totalTimeSec: number;
  readonly tickCount: number;
  readonly createdAtIso: string;
}

export interface GhostRecording extends GhostRecordingMetadata {
  readonly runs: readonly GhostControlRun[];
}

export interface GhostRecorderOptions {
  readonly volFingerprint: string;
  readonly trackId: string;
  readonly carId: number;
  readonly bodyCode: string;
  readonly paintIndex: number;
  readonly transmissionMode?: TransmissionMode;
  readonly absEnabled?: boolean;
  readonly spawnPose: GhostSpawnPose;
  readonly seed?: number;
  readonly fixedDt?: number;
}

export interface GhostFinalizeOptions {
  readonly bestLapTimeSec: number | null;
  readonly totalTimeSec?: number;
  readonly createdAtIso?: string;
}

interface MutableGhostControlRun {
  count: number;
  readonly throttle: number;
  readonly brake: number;
  readonly handbrake: number;
  readonly steer: number;
  readonly shiftUp: boolean;
  readonly shiftDown: boolean;
}

interface MutableVehicleControls {
  throttle: number;
  brake: number;
  handbrake: number;
  steer: number;
  shiftUp: boolean;
  shiftDown: boolean;
}

const NEUTRAL_PLAYBACK_CONTROLS: VehicleControls = Object.freeze({
  throttle: 0,
  brake: 0,
  handbrake: 0,
  steer: 0,
  shiftUp: false,
  shiftDown: false,
});

function sanitizeChannel(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const clamped = value < min ? min : value > max ? max : value;
  return Object.is(clamped, -0) ? 0 : clamped;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Builds the canonical IndexedDB storage key for a best track ghost scoped to a user's `GT2.VOL`
 * fingerprint (plus optional `carId` if caller scopes per car).
 */
export function buildGhostStorageKey(
  volFingerprint: string,
  trackId: string,
  carId?: number,
): string {
  const normFp = volFingerprint.trim();
  const normTrack = trackId.trim().toLowerCase();
  if (carId !== undefined && Number.isInteger(carId) && carId >= 0) {
    return `ghost:v${String(GHOST_FORMAT_VERSION)}:${normFp}:${normTrack}:car:${String(carId)}`;
  }
  return `ghost:v${String(GHOST_FORMAT_VERSION)}:${normFp}:${normTrack}`;
}

/**
 * Returns the primary comparison metric (seconds) for deciding whether a candidate ghost beats an
 * existing saved ghost: prefers `bestLapTimeSec` when valid, otherwise falls back to `totalTimeSec`.
 */
export function getGhostComparisonTimeSec(
  recording: Pick<GhostRecordingMetadata, 'bestLapTimeSec' | 'totalTimeSec'>,
): number {
  if (
    recording.bestLapTimeSec !== null &&
    Number.isFinite(recording.bestLapTimeSec) &&
    recording.bestLapTimeSec > 0
  ) {
    return recording.bestLapTimeSec;
  }
  return Number.isFinite(recording.totalTimeSec) && recording.totalTimeSec > 0
    ? recording.totalTimeSec
    : Infinity;
}

/**
 * Stateful, zero-allocation-per-repeat deterministic `VehicleControls` recorder (`M10.6`).
 * Coalesces identical consecutive 120 Hz ticks into RLE runs while preserving exact IEEE-754
 * values so replaying on a fresh `VehicleSimulation` is bit-identical.
 */
export class GhostRecorder {
  private readonly volFingerprint: string;
  private readonly trackId: string;
  private readonly carId: number;
  private readonly bodyCode: string;
  private readonly paintIndex: number;
  private readonly transmissionMode: TransmissionMode;
  private readonly absEnabled: boolean;
  private spawnPose: GhostSpawnPose;
  private readonly seed: number;
  private readonly fixedDt: number;

  private readonly runs: MutableGhostControlRun[] = [];
  private tickCount = 0;

  public constructor(options: GhostRecorderOptions) {
    this.volFingerprint = options.volFingerprint.trim();
    this.trackId = options.trackId.trim().toLowerCase();
    this.carId = options.carId >>> 0;
    this.bodyCode = options.bodyCode.trim().toLowerCase();
    this.paintIndex = Math.max(0, Math.trunc(options.paintIndex));
    this.transmissionMode = options.transmissionMode ?? 'auto';
    this.absEnabled = options.absEnabled ?? true;
    this.spawnPose = {
      position: {
        x: options.spawnPose.position.x,
        y: options.spawnPose.position.y,
        z: options.spawnPose.position.z,
      },
      yawRad: options.spawnPose.yawRad,
    };
    this.seed = (options.seed ?? DEFAULT_GHOST_SEED) >>> 0;
    this.fixedDt = isFinitePositive(options.fixedDt) ? options.fixedDt : GHOST_FIXED_DT;
  }

  public getTickCount(): number {
    return this.tickCount;
  }

  public getRunCount(): number {
    return this.runs.length;
  }

  public getElapsedSeconds(): number {
    return this.tickCount * this.fixedDt;
  }

  public reset(nextSpawnPose?: GhostSpawnPose): void {
    this.runs.length = 0;
    this.tickCount = 0;
    if (nextSpawnPose !== undefined) {
      this.spawnPose = {
        position: {
          x: nextSpawnPose.position.x,
          y: nextSpawnPose.position.y,
          z: nextSpawnPose.position.z,
        },
        yawRad: nextSpawnPose.yawRad,
      };
    }
  }

  /**
   * Appends one fixed-dt tick of `VehicleControls` (sanitized identically to simulation inputs).
   * Returns `false` if the recording reached `GHOST_MAX_TICKS`.
   */
  public recordTick(controls: VehicleControls): boolean {
    if (this.tickCount >= GHOST_MAX_TICKS) {
      return false;
    }

    const throttle = sanitizeChannel(controls.throttle, 0, 1);
    const brake = sanitizeChannel(controls.brake, 0, 1);
    const handbrake = sanitizeChannel(controls.handbrake, 0, 1);
    const steer = sanitizeChannel(controls.steer, -1, 1);
    const shiftUp = controls.shiftUp === true;
    const shiftDown = controls.shiftDown === true;

    const last = this.runs.length > 0 ? this.runs[this.runs.length - 1] : undefined;
    if (
      last !== undefined &&
      Object.is(last.throttle, throttle) &&
      Object.is(last.brake, brake) &&
      Object.is(last.handbrake, handbrake) &&
      Object.is(last.steer, steer) &&
      last.shiftUp === shiftUp &&
      last.shiftDown === shiftDown
    ) {
      last.count += 1;
    } else {
      this.runs.push({
        count: 1,
        throttle,
        brake,
        handbrake,
        steer,
        shiftUp,
        shiftDown,
      });
    }

    this.tickCount += 1;
    return true;
  }

  /**
   * Produces an immutable `GhostRecording` snapshot of all ticks recorded so far.
   * Does not clear the recorder so multi-lap sessions can keep recording for a faster lap.
   */
  public finalize(options: GhostFinalizeOptions): GhostRecording {
    const bestLapTimeSec =
      options.bestLapTimeSec !== null && isFinitePositive(options.bestLapTimeSec)
        ? options.bestLapTimeSec
        : null;
    const totalTimeSec = isFiniteNonNegative(options.totalTimeSec)
      ? options.totalTimeSec
      : this.tickCount * this.fixedDt;
    const createdAtIso = options.createdAtIso ?? new Date().toISOString();

    const clonedRuns: GhostControlRun[] = this.runs.map((r) => ({
      count: r.count,
      throttle: r.throttle,
      brake: r.brake,
      handbrake: r.handbrake,
      steer: r.steer,
      shiftUp: r.shiftUp,
      shiftDown: r.shiftDown,
    }));

    return {
      version: GHOST_FORMAT_VERSION,
      volFingerprint: this.volFingerprint,
      trackId: this.trackId,
      carId: this.carId,
      bodyCode: this.bodyCode,
      paintIndex: this.paintIndex,
      transmissionMode: this.transmissionMode,
      absEnabled: this.absEnabled,
      spawnPose: {
        position: { ...this.spawnPose.position },
        yawRad: this.spawnPose.yawRad,
      },
      seed: this.seed,
      fixedDt: this.fixedDt,
      bestLapTimeSec,
      totalTimeSec,
      tickCount: this.tickCount,
      createdAtIso,
      runs: clonedRuns,
    };
  }
}

/**
 * Zero-allocation-per-tick deterministic playback cursor for a `GhostRecording` (`M10.6`).
 */
export class GhostPlayer {
  private readonly recording: GhostRecording;
  private runIndex = 0;
  private runOffset = 0;
  private tickIndex = 0;
  private readonly scratchControls: MutableVehicleControls = {
    throttle: 0,
    brake: 0,
    handbrake: 0,
    steer: 0,
    shiftUp: false,
    shiftDown: false,
  };

  public constructor(recording: GhostRecording) {
    this.recording = recording;
  }

  public getRecording(): GhostRecording {
    return this.recording;
  }

  public getTickIndex(): number {
    return this.tickIndex;
  }

  public isFinished(): boolean {
    return this.tickIndex >= this.recording.tickCount || this.runIndex >= this.recording.runs.length;
  }

  public getProgressRatio(): number {
    if (this.recording.tickCount <= 0) {
      return 1;
    }
    return Math.min(1, this.tickIndex / this.recording.tickCount);
  }

  public reset(): void {
    this.runIndex = 0;
    this.runOffset = 0;
    this.tickIndex = 0;
  }

  /**
   * Advances by one fixed-dt tick and returns the exact recorded `VehicleControls`.
   * Once the recording finishes, returns neutral braking controls cleanly without throwing.
   */
  public stepTick(): VehicleControls {
    while (this.runIndex < this.recording.runs.length) {
      const run = this.recording.runs[this.runIndex]!;
      if (this.runOffset < run.count) {
        this.scratchControls.throttle = run.throttle;
        this.scratchControls.brake = run.brake;
        this.scratchControls.handbrake = run.handbrake;
        this.scratchControls.steer = run.steer;
        this.scratchControls.shiftUp = run.shiftUp;
        this.scratchControls.shiftDown = run.shiftDown;

        this.runOffset += 1;
        this.tickIndex += 1;
        if (this.runOffset >= run.count) {
          this.runIndex += 1;
          this.runOffset = 0;
        }
        return this.scratchControls;
      }
      this.runIndex += 1;
      this.runOffset = 0;
    }

    return NEUTRAL_PLAYBACK_CONTROLS;
  }
}

// ============================================================================
// Compact Lossless RLE Binary Codec (`OG2G` v1)
// ============================================================================
//
// Layout (little-endian):
//   0x00  uint32  magic ("OG2G")
//   0x04  uint16  version (1)
//   0x06  uint16  reserved (0)
//   0x08  uint32  metaJsonByteLength
//   0x0C  uint8[] UTF-8 JSON metadata (GhostRecordingMetadata)
//   next  uint32  runCount
//   next  run[runCount]:
//     uint8 analogCodes:
//       bits 0..1: throttle  (0=0.0, 1=1.0, 2=prev, 3=float64 LE)
//       bits 2..3: brake     (0=0.0, 1=1.0, 2=prev, 3=float64 LE)
//       bits 4..5: handbrake (0=0.0, 1=1.0, 2=prev, 3=float64 LE)
//       bits 6..7: steer     (0=0.0, 1=prev, 2=±1.0 via flag bit 2, 3=float64 LE)
//     uint8 flags:
//       bit 0: shiftUp
//       bit 1: shiftDown
//       bit 2: steerIsNegativeOne (used when steer code === 2)
//     ULEB128  runLength (>= 1)
//     float64 LE for each channel encoded with code 3 (throttle, brake, handbrake, steer order)

const CH_ZERO = 0;
const CH_ONE = 1;
const CH_PREV = 2;
const CH_F64 = 3;

const STEER_ZERO = 0;
const STEER_PREV = 1;
const STEER_UNIT = 2;
const STEER_F64 = 3;

const FLAG_SHIFT_UP = 1 << 0;
const FLAG_SHIFT_DOWN = 1 << 1;
const FLAG_STEER_NEG = 1 << 2;

function encodeUnipolarCode(value: number, prev: number): number {
  if (value === 0) {
    return CH_ZERO;
  }
  if (value === 1) {
    return CH_ONE;
  }
  if (Object.is(value, prev)) {
    return CH_PREV;
  }
  return CH_F64;
}

function encodeSteerCode(value: number, prev: number): { readonly code: number; readonly neg: boolean } {
  if (value === 0) {
    return { code: STEER_ZERO, neg: false };
  }
  if (value === 1) {
    return { code: STEER_UNIT, neg: false };
  }
  if (value === -1) {
    return { code: STEER_UNIT, neg: true };
  }
  if (Object.is(value, prev)) {
    return { code: STEER_PREV, neg: false };
  }
  return { code: STEER_F64, neg: false };
}

function uleb128ByteLength(value: number): number {
  let v = value >>> 0;
  let bytes = 1;
  while (v >= 0x80) {
    v >>>= 7;
    bytes += 1;
  }
  return bytes;
}

function writeUleb128(out: Uint8Array, offset: number, value: number): number {
  let v = value >>> 0;
  let pos = offset;
  while (v >= 0x80) {
    out[pos] = (v & 0x7f) | 0x80;
    pos += 1;
    v >>>= 7;
  }
  out[pos] = v & 0x7f;
  return pos + 1;
}

function readUleb128(bytes: Uint8Array, offset: number): { readonly value: number; readonly nextOffset: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const b = bytes[pos]!;
    pos += 1;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 28) {
      throw new GhostFormatError('CorruptStream', 'Ghost RLE run-length varint overflowed 32 bits.');
    }
  }
  throw new GhostFormatError('TruncatedData', 'Unexpected EOF while reading ghost RLE run length.');
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Serializes a `GhostRecording` into a compact, bit-exact binary `Uint8Array` (`OG2G` v1).
 */
export function encodeGhostRecording(recording: GhostRecording): Uint8Array {
  const metadata: GhostRecordingMetadata = {
    version: GHOST_FORMAT_VERSION,
    volFingerprint: recording.volFingerprint,
    trackId: recording.trackId,
    carId: recording.carId >>> 0,
    bodyCode: recording.bodyCode,
    paintIndex: Math.max(0, Math.trunc(recording.paintIndex)),
    transmissionMode: recording.transmissionMode,
    absEnabled: recording.absEnabled,
    spawnPose: {
      position: {
        x: recording.spawnPose.position.x,
        y: recording.spawnPose.position.y,
        z: recording.spawnPose.position.z,
      },
      yawRad: recording.spawnPose.yawRad,
    },
    seed: recording.seed >>> 0,
    fixedDt: recording.fixedDt,
    bestLapTimeSec: recording.bestLapTimeSec,
    totalTimeSec: recording.totalTimeSec,
    tickCount: recording.tickCount,
    createdAtIso: recording.createdAtIso,
  };

  const metaBytes = encodeUtf8(JSON.stringify(metadata));

  // Pass 1: measure exact payload size so we allocate exactly once.
  let streamBytes = 0;
  let prevThrottle = 0;
  let prevBrake = 0;
  let prevHandbrake = 0;
  let prevSteer = 0;

  for (let i = 0; i < recording.runs.length; i += 1) {
    const run = recording.runs[i]!;
    if (!Number.isInteger(run.count) || run.count <= 0) {
      throw new GhostFormatError(
        'CorruptStream',
        `Ghost run #${String(i)} has invalid count ${String(run.count)}.`,
      );
    }
    const tCode = encodeUnipolarCode(run.throttle, prevThrottle);
    const bCode = encodeUnipolarCode(run.brake, prevBrake);
    const hCode = encodeUnipolarCode(run.handbrake, prevHandbrake);
    const sEnc = encodeSteerCode(run.steer, prevSteer);

    streamBytes += 2 + uleb128ByteLength(run.count);
    if (tCode === CH_F64) streamBytes += 8;
    if (bCode === CH_F64) streamBytes += 8;
    if (hCode === CH_F64) streamBytes += 8;
    if (sEnc.code === STEER_F64) streamBytes += 8;

    prevThrottle = run.throttle;
    prevBrake = run.brake;
    prevHandbrake = run.handbrake;
    prevSteer = run.steer;
  }

  const totalBytes = 12 + metaBytes.byteLength + 4 + streamBytes;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint32(0, GHOST_BINARY_MAGIC, true);
  view.setUint16(4, GHOST_FORMAT_VERSION, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, metaBytes.byteLength, true);
  out.set(metaBytes, 12);

  let pos = 12 + metaBytes.byteLength;
  view.setUint32(pos, recording.runs.length, true);
  pos += 4;

  // Pass 2: write runs
  prevThrottle = 0;
  prevBrake = 0;
  prevHandbrake = 0;
  prevSteer = 0;

  for (let i = 0; i < recording.runs.length; i += 1) {
    const run = recording.runs[i]!;
    const tCode = encodeUnipolarCode(run.throttle, prevThrottle);
    const bCode = encodeUnipolarCode(run.brake, prevBrake);
    const hCode = encodeUnipolarCode(run.handbrake, prevHandbrake);
    const sEnc = encodeSteerCode(run.steer, prevSteer);

    const analogCodes = tCode | (bCode << 2) | (hCode << 4) | (sEnc.code << 6);
    const flags =
      (run.shiftUp ? FLAG_SHIFT_UP : 0) |
      (run.shiftDown ? FLAG_SHIFT_DOWN : 0) |
      (sEnc.neg ? FLAG_STEER_NEG : 0);

    out[pos] = analogCodes;
    out[pos + 1] = flags;
    pos = writeUleb128(out, pos + 2, run.count);

    if (tCode === CH_F64) {
      view.setFloat64(pos, run.throttle, true);
      pos += 8;
    }
    if (bCode === CH_F64) {
      view.setFloat64(pos, run.brake, true);
      pos += 8;
    }
    if (hCode === CH_F64) {
      view.setFloat64(pos, run.handbrake, true);
      pos += 8;
    }
    if (sEnc.code === STEER_F64) {
      view.setFloat64(pos, run.steer, true);
      pos += 8;
    }

    prevThrottle = run.throttle;
    prevBrake = run.brake;
    prevHandbrake = run.handbrake;
    prevSteer = run.steer;
  }

  return out;
}

function validateDecodedMetadata(raw: unknown): GhostRecordingMetadata {
  if (typeof raw !== 'object' || raw === null) {
    throw new GhostFormatError('CorruptMetadata', 'Ghost metadata JSON is not an object.');
  }
  const obj = raw as Record<string, unknown>;
  const spawnRaw = obj['spawnPose'];
  if (typeof spawnRaw !== 'object' || spawnRaw === null) {
    throw new GhostFormatError('CorruptMetadata', 'Ghost metadata missing spawnPose.');
  }
  const spawnObj = spawnRaw as Record<string, unknown>;
  const posRaw = spawnObj['position'];
  if (typeof posRaw !== 'object' || posRaw === null) {
    throw new GhostFormatError('CorruptMetadata', 'Ghost metadata missing spawnPose.position.');
  }
  const posObj = posRaw as Record<string, unknown>;

  if (
    typeof obj['volFingerprint'] !== 'string' ||
    typeof obj['trackId'] !== 'string' ||
    obj['trackId'].trim().length === 0 ||
    !Number.isInteger(obj['carId']) ||
    (obj['carId'] as number) < 0 ||
    typeof obj['bodyCode'] !== 'string' ||
    obj['bodyCode'].trim().length === 0 ||
    !Number.isInteger(obj['paintIndex']) ||
    (obj['paintIndex'] as number) < 0 ||
    (obj['transmissionMode'] !== 'auto' && obj['transmissionMode'] !== 'manual') ||
    typeof obj['absEnabled'] !== 'boolean' ||
    !isFiniteNumber(posObj['x']) ||
    !isFiniteNumber(posObj['y']) ||
    !isFiniteNumber(posObj['z']) ||
    !isFiniteNumber(spawnObj['yawRad']) ||
    !Number.isInteger(obj['seed']) ||
    !isFinitePositive(obj['fixedDt']) ||
    (obj['bestLapTimeSec'] !== null && !isFinitePositive(obj['bestLapTimeSec'])) ||
    !isFiniteNonNegative(obj['totalTimeSec']) ||
    !Number.isInteger(obj['tickCount']) ||
    (obj['tickCount'] as number) < 0 ||
    (obj['tickCount'] as number) > GHOST_MAX_TICKS ||
    typeof obj['createdAtIso'] !== 'string'
  ) {
    throw new GhostFormatError('CorruptMetadata', 'Ghost metadata contains invalid or missing fields.');
  }

  return {
    version: GHOST_FORMAT_VERSION,
    volFingerprint: obj['volFingerprint'],
    trackId: obj['trackId'].trim().toLowerCase(),
    carId: (obj['carId'] as number) >>> 0,
    bodyCode: obj['bodyCode'].trim().toLowerCase(),
    paintIndex: obj['paintIndex'] as number,
    transmissionMode: obj['transmissionMode'],
    absEnabled: obj['absEnabled'],
    spawnPose: {
      position: {
        x: posObj['x'],
        y: posObj['y'],
        z: posObj['z'],
      },
      yawRad: spawnObj['yawRad'],
    },
    seed: (obj['seed'] as number) >>> 0,
    fixedDt: obj['fixedDt'],
    bestLapTimeSec: obj['bestLapTimeSec'] as number | null,
    totalTimeSec: obj['totalTimeSec'],
    tickCount: obj['tickCount'] as number,
    createdAtIso: obj['createdAtIso'],
  };
}

/**
 * Decodes and strictly validates an `OG2G` v1 binary ghost recording payload.
 */
export function decodeGhostRecording(bytes: Uint8Array): GhostRecording {
  if (bytes.byteLength < 16) {
    throw new GhostFormatError('TruncatedData', 'Ghost binary payload is smaller than the 16-byte header.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GHOST_BINARY_MAGIC) {
    throw new GhostFormatError(
      'InvalidMagic',
      `Invalid ghost binary magic 0x${magic.toString(16).padStart(8, '0')}.`,
    );
  }

  const version = view.getUint16(4, true);
  if (version !== GHOST_FORMAT_VERSION) {
    throw new GhostFormatError(
      'UnsupportedVersion',
      `Unsupported ghost binary version ${String(version)} (expected ${String(GHOST_FORMAT_VERSION)}).`,
    );
  }

  const metaLen = view.getUint32(8, true);
  if (metaLen === 0 || metaLen > GHOST_MAX_META_BYTES || 12 + metaLen + 4 > bytes.byteLength) {
    throw new GhostFormatError('TruncatedData', 'Ghost metadata length exceeds payload bounds.');
  }

  let parsedMeta: unknown;
  try {
    const json = decodeUtf8(bytes.subarray(12, 12 + metaLen));
    parsedMeta = JSON.parse(json);
  } catch {
    throw new GhostFormatError('CorruptMetadata', 'Failed to parse ghost UTF-8 JSON metadata.');
  }
  const meta = validateDecodedMetadata(parsedMeta);

  let pos = 12 + metaLen;
  const runCount = view.getUint32(pos, true);
  pos += 4;
  if (runCount > GHOST_MAX_TICKS) {
    throw new GhostFormatError('CorruptStream', `Ghost run count ${String(runCount)} exceeds limit.`);
  }

  const runs: GhostControlRun[] = [];
  let totalDecodedTicks = 0;
  let prevThrottle = 0;
  let prevBrake = 0;
  let prevHandbrake = 0;
  let prevSteer = 0;

  for (let i = 0; i < runCount; i += 1) {
    if (pos + 2 > bytes.byteLength) {
      throw new GhostFormatError('TruncatedData', `Truncated ghost run #${String(i)} header.`);
    }
    const analogCodes = bytes[pos]!;
    const flags = bytes[pos + 1]!;
    pos += 2;

    const { value: count, nextOffset } = readUleb128(bytes, pos);
    pos = nextOffset;
    if (count === 0) {
      throw new GhostFormatError('CorruptStream', `Ghost run #${String(i)} has zero tick count.`);
    }

    const tCode = analogCodes & 0x03;
    const bCode = (analogCodes >>> 2) & 0x03;
    const hCode = (analogCodes >>> 4) & 0x03;
    const sCode = (analogCodes >>> 6) & 0x03;

    const readFloat64 = (): number => {
      if (pos + 8 > bytes.byteLength) {
        throw new GhostFormatError('TruncatedData', `Truncated float64 in ghost run #${String(i)}.`);
      }
      const value = view.getFloat64(pos, true);
      pos += 8;
      if (!Number.isFinite(value)) {
        throw new GhostFormatError('CorruptStream', `Non-finite float64 in ghost run #${String(i)}.`);
      }
      return value;
    };

    const throttle =
      tCode === CH_ZERO
        ? 0
        : tCode === CH_ONE
          ? 1
          : tCode === CH_PREV
            ? prevThrottle
            : sanitizeChannel(readFloat64(), 0, 1);

    const brake =
      bCode === CH_ZERO
        ? 0
        : bCode === CH_ONE
          ? 1
          : bCode === CH_PREV
            ? prevBrake
            : sanitizeChannel(readFloat64(), 0, 1);

    const handbrake =
      hCode === CH_ZERO
        ? 0
        : hCode === CH_ONE
          ? 1
          : hCode === CH_PREV
            ? prevHandbrake
            : sanitizeChannel(readFloat64(), 0, 1);

    const steer =
      sCode === STEER_ZERO
        ? 0
        : sCode === STEER_PREV
          ? prevSteer
          : sCode === STEER_UNIT
            ? (flags & FLAG_STEER_NEG) !== 0
              ? -1
              : 1
            : sanitizeChannel(readFloat64(), -1, 1);

    const shiftUp = (flags & FLAG_SHIFT_UP) !== 0;
    const shiftDown = (flags & FLAG_SHIFT_DOWN) !== 0;

    runs.push({
      count,
      throttle,
      brake,
      handbrake,
      steer,
      shiftUp,
      shiftDown,
    });

    prevThrottle = throttle;
    prevBrake = brake;
    prevHandbrake = handbrake;
    prevSteer = steer;

    totalDecodedTicks += count;
    if (totalDecodedTicks > GHOST_MAX_TICKS) {
      throw new GhostFormatError('CorruptStream', 'Decoded ghost ticks exceed maximum limit.');
    }
  }

  if (pos !== bytes.byteLength) {
    throw new GhostFormatError(
      'CorruptStream',
      `Unexpected trailing bytes (${String(bytes.byteLength - pos)}) after ghost stream.`,
    );
  }

  if (totalDecodedTicks !== meta.tickCount) {
    throw new GhostFormatError(
      'TickCountMismatch',
      `Decoded ${String(totalDecodedTicks)} ticks, expected ${String(meta.tickCount)}.`,
    );
  }

  return {
    ...meta,
    runs,
  };
}
