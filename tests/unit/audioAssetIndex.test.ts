import { describe, expect, it } from 'vitest';
import { AssetRepository, AudioAssetIndex } from '../../src/assets';
import {
  ENGN_HEADER_BYTES,
  ENGN_MAGIC_LE,
  ENGN_MAX_RPM_SENTINEL,
  ENGN_SPU_UNITY_PITCH,
  INST_HEADER_BYTES,
  INST_MAGIC_LE,
  INST_TONE_ENTRY_BYTES,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
} from '../../src/formats/audio';
import type { VolEntry } from '../../src/formats/vol';
import { BufferByteSource } from '../../src/io';
import {
  VolReaderRpcClient,
  bindVolReaderRpcServer,
  type RpcEndpoint,
  type RpcErrorEventLike,
  type RpcMessageEventLike,
  type RpcMessageTransport,
} from '../../src/workers';
import { buildSyntheticVol } from '../fixtures/buildVol';

function makeLoopAdpcm(loopBlocks: number): Uint8Array {
  const out = new Uint8Array((1 + loopBlocks) * 16);
  for (let b = 1; b <= loopBlocks; b += 1) {
    const off = b * 16;
    out[off] = 0x02;
    let flags = SPU_ADPCM_FLAG_LOOP_REPEAT;
    if (b === 1) flags |= SPU_ADPCM_FLAG_LOOP_START;
    if (b === loopBlocks) flags |= SPU_ADPCM_FLAG_END;
    out[off + 1] = flags;
    out.fill(0x22, off + 2, off + 16);
  }
  return out;
}

function makeOneShotAdpcm(bodyBlocks: number): Uint8Array {
  const out = new Uint8Array((1 + bodyBlocks + 1) * 16);
  for (let b = 1; b <= bodyBlocks; b += 1) {
    const off = b * 16;
    out[off] = 0x02;
    let flags = 0;
    if (b === 1) flags |= SPU_ADPCM_FLAG_LOOP_START;
    if (b === bodyBlocks) flags |= SPU_ADPCM_FLAG_END;
    out[off + 1] = flags;
    out.fill(0x33, off + 2, off + 16);
  }
  const sentinel = (1 + bodyBlocks) * 16;
  out[sentinel + 1] = 0x07;
  out.fill(0x77, sentinel + 2, sentinel + 16);
  return out;
}

function buildSyntheticEngnFile(rpms: readonly number[], pitchRaw = 2048): Uint8Array {
  const chunk = makeLoopAdpcm(3);
  const adpcmOffset = ENGN_HEADER_BYTES + rpms.length * 16;
  const out = new Uint8Array(adpcmOffset + chunk.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0x00, ENGN_MAGIC_LE, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x10, chunk.byteLength, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, rpms.length, true);
  dv.setUint32(0x1c, ENGN_HEADER_BYTES, true);
  for (let i = 0; i < rpms.length; i += 1) {
    const off = ENGN_HEADER_BYTES + i * 16;
    dv.setUint16(off, rpms[i]!, true);
    dv.setUint16(off + 2, i === 0 ? 0 : rpms[i]!, true);
    dv.setUint16(off + 4, i === rpms.length - 1 ? ENGN_MAX_RPM_SENTINEL : rpms[i]!, true);
    dv.setUint16(off + 6, 12000, true);
    dv.setUint16(off + 8, pitchRaw, true);
    dv.setUint32(off + 12, 0, true);
  }
  out.set(chunk, adpcmOffset);
  return out;
}

function buildStubEngnFile(): Uint8Array {
  const out = new Uint8Array(4080);
  const dv = new DataView(out.buffer);
  dv.setUint32(0x00, ENGN_MAGIC_LE, true);
  dv.setUint32(0x08, 0x50, true);
  dv.setUint32(0x10, 4000, true);
  dv.setUint32(0x14, 0x50, true);
  dv.setUint32(0x18, 2, true);
  dv.setUint32(0x1c, 0x30, true);
  dv.setUint16(0x30, 2800, true);
  dv.setUint16(0x34, 2800, true);
  dv.setUint16(0x36, 12900, true);
  dv.setUint16(0x38, 2294, true);
  dv.setUint16(0x40, 5000, true);
  dv.setUint16(0x42, 5000, true);
  dv.setUint16(0x44, 32767, true);
  dv.setUint16(0x46, 12900, true);
  dv.setUint16(0x48, ENGN_SPU_UNITY_PITCH, true);
  out[0x50 + 16 + 1] = SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT;
  out[4080 - 16 + 1] = SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT;
  return out;
}

function buildRaceSfxInstFile(): Uint8Array {
  const oneShot = makeOneShotAdpcm(2); // 4 blocks = 64 B
  const loop = makeLoopAdpcm(2); // 3 blocks = 48 B
  const toneTableOffset = INST_HEADER_BYTES;
  const programTableOffset = toneTableOffset + 2 * INST_TONE_ENTRY_BYTES;
  const progDataStart = programTableOffset + 8;
  const adpcmOffset = (progDataStart + 10 + 15) & ~15;
  const adpcmSize = oneShot.byteLength + loop.byteLength;
  const out = new Uint8Array(adpcmOffset + adpcmSize);
  const dv = new DataView(out.buffer);

  dv.setUint32(0x00, INST_MAGIC_LE, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x10, adpcmSize, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, 2, true);
  dv.setUint32(0x1c, toneTableOffset, true);
  dv.setUint32(0x20, 2, true);
  dv.setUint32(0x24, programTableOffset, true);

  // Tone 0: one-shot
  dv.setUint16(toneTableOffset + 0, 0, true);
  dv.setUint16(toneTableOffset + 2, 12000, true);
  out[toneTableOffset + 5] = 72;
  dv.setUint16(toneTableOffset + 6, 8, true);
  out[toneTableOffset + 9] = 64;
  out[toneTableOffset + 12] = 60;
  out[toneTableOffset + 13] = 60;

  // Tone 1: loop
  const t1 = toneTableOffset + INST_TONE_ENTRY_BYTES;
  dv.setUint16(t1 + 0, oneShot.byteLength / 8, true);
  dv.setUint16(t1 + 2, 14000, true);
  out[t1 + 5] = 84;
  dv.setUint16(t1 + 6, 0, true);
  out[t1 + 9] = 64;
  out[t1 + 12] = 60;
  out[t1 + 13] = 60;

  // Prog 0 -> [0], Prog 1 -> [1]
  dv.setUint32(programTableOffset + 0, progDataStart, true);
  dv.setUint32(programTableOffset + 4, progDataStart + 5, true);
  out[progDataStart] = 1;
  out[progDataStart + 4] = 0;
  out[progDataStart + 5] = 1;
  out[progDataStart + 9] = 1;

  out.set(oneShot, adpcmOffset);
  out.set(loop, adpcmOffset + oneShot.byteLength);
  return out;
}

function createInMemoryRpcPair(): {
  readonly clientEndpoint: RpcEndpoint;
  readonly serverTransport: RpcMessageTransport;
} {
  const clientListeners = new Set<(event: RpcMessageEventLike) => void>();
  const serverListeners = new Set<(event: RpcMessageEventLike) => void>();

  function addClientListener(type: 'message', listener: (event: RpcMessageEventLike) => void): void;
  function addClientListener(type: 'error', listener: (event: RpcErrorEventLike) => void): void;
  function addClientListener(
    type: 'message' | 'error',
    listener: ((event: RpcMessageEventLike) => void) | ((event: RpcErrorEventLike) => void),
  ): void {
    if (type === 'message') {
      clientListeners.add(listener as (event: RpcMessageEventLike) => void);
    }
  }

  function removeClientListener(type: 'message', listener: (event: RpcMessageEventLike) => void): void;
  function removeClientListener(type: 'error', listener: (event: RpcErrorEventLike) => void): void;
  function removeClientListener(
    type: 'message' | 'error',
    listener: ((event: RpcMessageEventLike) => void) | ((event: RpcErrorEventLike) => void),
  ): void {
    if (type === 'message') {
      clientListeners.delete(listener as (event: RpcMessageEventLike) => void);
    }
  }

  const clientEndpoint: RpcEndpoint = {
    postMessage(message: unknown, transfer?: Transferable[]): void {
      const cloned = structuredClone(message, transfer ? { transfer } : undefined);
      queueMicrotask(() => {
        for (const l of [...serverListeners]) {
          l({ data: cloned });
        }
      });
    },
    addEventListener: addClientListener,
    removeEventListener: removeClientListener,
    terminate(): void {
      clientListeners.clear();
      serverListeners.clear();
    },
  };

  const serverTransport: RpcMessageTransport = {
    postMessage(message: unknown, transfer?: Transferable[]): void {
      const cloned = structuredClone(message, transfer ? { transfer } : undefined);
      queueMicrotask(() => {
        for (const l of [...clientListeners]) {
          l({ data: cloned });
        }
      });
    },
    addEventListener(type: 'message', listener: (event: RpcMessageEventLike) => void): void {
      if (type === 'message') serverListeners.add(listener);
    },
    removeEventListener(type: 'message', listener: (event: RpcMessageEventLike) => void): void {
      if (type === 'message') serverListeners.delete(listener);
    },
  };

  return { clientEndpoint, serverTransport };
}

describe('M11.7 AudioAssetIndex, worker RPC Transferable decoding & AssetRepository cache', () => {
  it('indexes engine/*.es variants by numeric soundId and sorts sound/*.ins by size', () => {
    const entries: VolEntry[] = [
      { path: 'engine/00042.es', kind: 'file', address: 0, size: 50000, unixTime: 0, isGzip: false },
      { path: 'engine/00042_n0.es', kind: 'file', address: 0, size: 4080, unixTime: 0, isGzip: false },
      { path: 'engine/00042_n1.es', kind: 'file', address: 0, size: 42000, unixTime: 0, isGzip: false },
      { path: 'engine/00042_t0.es', kind: 'file', address: 0, size: 45000, unixTime: 0, isGzip: false },
      { path: 'sound/bank_big.ins', kind: 'file', address: 0, size: 120000, unixTime: 0, isGzip: false },
      { path: 'sound/bank_small.ins', kind: 'file', address: 0, size: 30000, unixTime: 0, isGzip: false },
    ];

    const index = new AudioAssetIndex(entries);
    expect(index.engineBankCount).toBe(1);
    expect(index.instBankCount).toBe(2);
    expect(index.listInstBankEntries().map((e) => e.path)).toEqual([
      'sound/bank_small.ins',
      'sound/bank_big.ins',
    ]);

    const naPaths = index.resolveEngineLoadPaths(42, false);
    expect(naPaths.basePath).toBe('engine/00042.es');
    expect(naPaths.primaryExhaustPath).toBe('engine/00042_n0.es');
    expect(naPaths.fallbackExhaustPath).toBe('engine/00042_n1.es');

    const turboPaths = index.resolveEngineLoadPaths(42, true);
    expect(turboPaths.primaryExhaustPath).toBe('engine/00042_t0.es');
    expect(turboPaths.fallbackExhaustPath).toBe('engine/00042_n0.es');
  });

  it('decodes ENGN (with stub fallback) and race-sfx INST inside worker RPC with Transferable PCM and caches in AssetRepository', async () => {
    const builtVol = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'engine',
        children: [
          { kind: 'file', name: '00007.es', data: buildSyntheticEngnFile([1000, 4000]) },
          // Primary _n0 is a 4,080 B stub; worker must fall back cleanly to _n1!
          { kind: 'file', name: '00007_n0.es', data: buildStubEngnFile() },
          { kind: 'file', name: '00007_n1.es', data: buildSyntheticEngnFile([1200, 5200]) },
        ],
      },
      {
        kind: 'dir',
        name: 'sound',
        children: [{ kind: 'file', name: 'sfx_test.ins', data: buildRaceSfxInstFile() }],
      },
    ]);

    const { clientEndpoint, serverTransport } = createInMemoryRpcPair();
    const server = bindVolReaderRpcServer(serverTransport, undefined, {
      createSource: () => new BufferByteSource(builtVol.bytes),
    });
    const client = new VolReaderRpcClient(clientEndpoint);

    const volBlob = new Blob([builtVol.bytes.slice()]);

    const info = await client.open(volBlob);
    const engineList = await client.list('engine');
    const soundList = await client.list('sound');
    const repo = new AssetRepository({
      volInfo: info,
      entries: [...engineList, ...soundList],
      backend: client,
    });

    const engineBundle = await repo.getEngineAudio(7, false);
    expect(engineBundle).not.toBeNull();
    expect(engineBundle?.base.bank.sampleCount).toBe(2);
    expect(engineBundle?.base.samples[0]?.pcm).toBeInstanceOf(Float32Array);
    // Worker skipped the 4,080 B _n0 stub and fell back cleanly to _n1!
    expect(engineBundle?.exhaust).not.toBeNull();
    expect(engineBundle?.exhaust?.bank.isStub).toBe(false);
    expect(engineBundle?.exhaust?.bank.entries[0]?.referenceRpm).toBe(1200);

    // Second call returns cached bundle without re-invoking worker
    const cachedEngine = await repo.getEngineAudio(7, false);
    expect(cachedEngine).toBe(engineBundle);

    const raceSfx = await repo.getRaceSfxBank();
    expect(raceSfx).not.toBeNull();
    expect(raceSfx?.bank.kind).toBe('race-sfx');
    expect(raceSfx?.tones).toHaveLength(2);
    expect(raceSfx?.tones[0]?.loop.hasLoop).toBe(false);
    expect(raceSfx?.tones[1]?.loop.hasLoop).toBe(true);

    repo.dispose();
    client.dispose(true);
    server.dispose();
  });
});
