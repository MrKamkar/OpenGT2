import { describe, expect, it } from 'vitest';
import {
  AudioLoopError,
  applyLoopPoints,
  buildAudioLoopSpec,
  createAudioBufferFromDecodedAdpcm,
  decodeSpuAdpcmToAudioBuffer,
  isWebAudioAvailable,
  type AudioBufferFactory,
  type AudioBufferLike,
  type AudioBufferSourceLike,
} from '../../src/audio';
import {
  SPU_ADPCM_BLOCK_BYTES,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  decodeSpuAdpcm,
} from '../../src/formats/audio';

interface MockAudioBuffer extends AudioBufferLike {
  readonly channels: readonly Float32Array[];
}

function createMockFactory(): AudioBufferFactory<MockAudioBuffer> {
  return {
    createBuffer(numberOfChannels: number, length: number, sampleRate: number): MockAudioBuffer {
      const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
      return {
        length,
        sampleRate,
        numberOfChannels,
        channels,
        getChannelData(channel: number): Float32Array {
          const ch = channels[channel];
          if (ch === undefined) {
            throw new RangeError(`Channel ${String(channel)} out of range`);
          }
          return ch;
        },
      };
    },
  };
}

function createMockSource(): AudioBufferSourceLike<MockAudioBuffer> {
  return {
    buffer: null,
    loop: false,
    loopStart: 0,
    loopEnd: 0,
  };
}

function buildAdpcmBlock(
  filter: number,
  shift: number,
  flags: number,
  nibbles: readonly number[] = [],
): Uint8Array {
  const block = new Uint8Array(SPU_ADPCM_BLOCK_BYTES);
  block[0] = ((filter & 0x07) << 4) | (shift & 0x0f);
  block[1] = flags & 0xff;
  for (let i = 0; i < 14; i += 1) {
    const low = (nibbles[i * 2] ?? 0) & 0x0f;
    const high = (nibbles[i * 2 + 1] ?? 0) & 0x0f;
    block[2 + i] = low | (high << 4);
  }
  return block;
}

function concatBlocks(...blocks: readonly Uint8Array[]): Uint8Array {
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.byteLength;
  }
  return out;
}

describe('Web Audio AudioBuffer and block-aligned loop helper (M11.3)', () => {
  it('verifies structural compatibility with native Web Audio types at compile time and safe Node detection', () => {
    // Compile-time assignability checks against DOM Web Audio interfaces.
    type AssertFactoryCompat = BaseAudioContext extends AudioBufferFactory<AudioBuffer> ? true : never;
    type AssertSourceCompat = AudioBufferSourceNode extends AudioBufferSourceLike<AudioBuffer> ? true : never;
    const factoryCompat: AssertFactoryCompat = true;
    const sourceCompat: AssertSourceCompat = true;
    expect(factoryCompat).toBe(true);
    expect(sourceCompat).toBe(true);

    // Safe boolean in headless Node (no ReferenceError).
    expect(typeof isWebAudioAvailable()).toBe('boolean');
  });

  it('builds a mono AudioBuffer with normalized PCM and disabled loop for one-shot SPU-ADPCM', () => {
    const factory = createMockFactory();
    const oneShotBytes = concatBlocks(
      buildAdpcmBlock(0, 0, 0x00),
      buildAdpcmBlock(0, 0, SPU_ADPCM_FLAG_END, [4, 8, 0]),
      buildAdpcmBlock(0, 0, SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT | SPU_ADPCM_FLAG_LOOP_START, [7]),
    );

    const decoded = decodeSpuAdpcm(oneShotBytes);
    const asset = createAudioBufferFromDecodedAdpcm(factory, decoded, 22050);

    expect(asset.sampleRate).toBe(22050);
    expect(asset.sampleCount).toBe(56);
    expect(asset.buffer.numberOfChannels).toBe(1);
    expect(asset.buffer.length).toBe(56);
    expect(asset.loopSpec).toEqual({
      loop: false,
      loopStartSample: 0,
      loopEndSample: 0,
      loopStartSeconds: 0,
      loopEndSeconds: 0,
    });

    const channel0 = asset.buffer.getChannelData(0);
    // Block 1 sample 0 = (4 << 12) / 32768 = 0.5; sample 1 = (-8 << 12) / 32768 = -1.0
    expect(channel0[28]).toBe(0.5);
    expect(channel0[29]).toBe(-1);

    const source = createMockSource();
    applyLoopPoints(source, asset);
    expect(source.buffer).toBe(asset.buffer);
    expect(source.loop).toBe(false);
    expect(source.loopStart).toBe(0);
    expect(source.loopEnd).toBe(0);
  });

  it('converts 28-sample-aligned loop points to seconds and enables steady-state loop settling by default', () => {
    const factory = createMockFactory();
    const leadZero = buildAdpcmBlock(0, 0, 0x00);
    const loopStart = buildAdpcmBlock(
      1,
      4,
      SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT,
      [0, 0, 0, 0],
    );
    const loopEnd = buildAdpcmBlock(
      1,
      4,
      SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT,
      Array.from({ length: 28 }, (_, idx) => (idx === 27 ? 4 : 0)),
    );
    const loopingBytes = concatBlocks(leadZero, loopStart, loopEnd);

    const settledAsset = decodeSpuAdpcmToAudioBuffer(factory, loopingBytes, 44100);
    expect(settledAsset.sampleCount).toBe(84);
    expect(settledAsset.loopSpec).toEqual({
      loop: true,
      loopStartSample: 28,
      loopEndSample: 84,
      loopStartSeconds: 28 / 44100,
      loopEndSeconds: 84 / 44100,
    });
    // Settled IIR loop wrap carries old=1024 -> (1024 * 60 + 32) >> 6 = 960 -> 960 / 32768.
    expect(settledAsset.buffer.getChannelData(0)[28]).toBeCloseTo(960 / 32768, 6);

    const rawAsset = decodeSpuAdpcmToAudioBuffer(factory, loopingBytes, 44100, {
      settleLoopState: false,
    });
    expect(rawAsset.buffer.getChannelData(0)[28]).toBe(0);

    const source = createMockSource();
    applyLoopPoints(source, settledAsset);
    expect(source.buffer).toBe(settledAsset.buffer);
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBe(28 / 44100);
    expect(source.loopEnd).toBe(84 / 44100);
  });

  it('rejects misaligned loop boundaries, invalid ranges, invalid sample rates, empty PCM, and missing AudioContext', () => {
    const factory = createMockFactory();

    const expectErrorCode = (fn: () => unknown, expectedCode: string): void => {
      try {
        fn();
        expect.unreachable(`Expected AudioLoopError(${expectedCode})`);
      } catch (err) {
        expect(err).toBeInstanceOf(AudioLoopError);
        expect((err as AudioLoopError).code).toBe(expectedCode);
      }
    };

    expectErrorCode(
      () =>
        buildAudioLoopSpec(
          {
            hasLoop: true,
            loopStartBlock: 0,
            loopEndBlock: 2,
            loopStartSample: 10,
            loopEndSample: 56,
          },
          56,
          44100,
        ),
      'MisalignedLoopPoint',
    );

    expectErrorCode(
      () =>
        buildAudioLoopSpec(
          {
            hasLoop: true,
            loopStartBlock: 1,
            loopEndBlock: 2,
            loopStartSample: 28,
            loopEndSample: 50,
          },
          56,
          44100,
        ),
      'MisalignedLoopPoint',
    );

    expectErrorCode(
      () =>
        buildAudioLoopSpec(
          {
            hasLoop: true,
            loopStartBlock: 2,
            loopEndBlock: 2,
            loopStartSample: 56,
            loopEndSample: 56,
          },
          56,
          44100,
        ),
      'InvalidLoopRange',
    );

    expectErrorCode(
      () =>
        buildAudioLoopSpec(
          {
            hasLoop: true,
            loopStartBlock: 0,
            loopEndBlock: 3,
            loopStartSample: 0,
            loopEndSample: 84,
          },
          56,
          44100,
        ),
      'InvalidLoopRange',
    );

    const validBlock = buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_END, [1]);
    expectErrorCode(() => decodeSpuAdpcmToAudioBuffer(null, validBlock, 44100), 'AudioUnavailable');
    expectErrorCode(
      () => createAudioBufferFromDecodedAdpcm(undefined, decodeSpuAdpcm(validBlock), 44100),
      'AudioUnavailable',
    );
    expectErrorCode(() => decodeSpuAdpcmToAudioBuffer(factory, validBlock, 0), 'InvalidSampleRate');
    expectErrorCode(
      () => decodeSpuAdpcmToAudioBuffer(factory, validBlock, Number.NaN),
      'InvalidSampleRate',
    );
    expectErrorCode(
      () => decodeSpuAdpcmToAudioBuffer(factory, new Uint8Array(0), 44100),
      'EmptyAudioData',
    );
  });
});
