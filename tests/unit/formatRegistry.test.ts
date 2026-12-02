import { describe, expect, it } from 'vitest';
import {
  FORMAT_REGISTRY,
  classifyFile,
  stripGzipExtension,
} from '../../src/formats/registry';

describe('file format classifier registry (M3.4)', () => {
  it('defines explicit evidence levels on all declarative registry entries', () => {
    expect(FORMAT_REGISTRY.length).toBeGreaterThanOrEqual(5);
    for (const entry of FORMAT_REGISTRY) {
      expect(['E0', 'E1', 'E2', 'E3']).toContain(entry.evidence);
      expect(entry.formatName.length).toBeGreaterThan(0);
    }
  });

  it('classifies GTFS, gzip, TIM, and CDO/CNO by magic bytes', () => {
    const gtfs = classifyFile({
      path: 'archive.vol',
      headBytes: new Uint8Array([0x47, 0x54, 0x46, 0x53, 0x00, 0x00, 0x00, 0x00, 0x01]),
    });
    expect(gtfs.id).toBe('gtfs');
    expect(gtfs.evidence).toBe('E3');
    expect(gtfs.matchedBy).toBe('magic+ext');

    const gzipNoExt = classifyFile({
      path: 'cars/hidden_gz.bin',
      headBytes: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
    });
    expect(gzipNoExt.id).toBe('gzip');
    expect(gzipNoExt.evidence).toBe('E3');
    expect(gzipNoExt.matchedBy).toBe('magic');

    const tim = classifyFile({
      path: 'unpacked/tex.bin',
      headBytes: new Uint8Array([0x10, 0x00, 0x00, 0x00, 0x08, 0x00]),
    });
    expect(tim.id).toBe('tim');
    expect(tim.evidence).toBe('E3');
    expect(tim.matchedBy).toBe('magic');

    const gm = classifyFile({
      path: 'menu/screen.gm',
      headBytes: new Uint8Array([0x47, 0x4d, 0x03, 0x00, 0x00, 0x00]),
    });
    expect(gm.id).toBe('gm');
    expect(gm.evidence).toBe('E3');
    expect(gm.matchedBy).toBe('magic+ext');

    const gtmp = classifyFile({
      path: 'menu/bg.gtmp',
      headBytes: new Uint8Array([0x47, 0x54, 0x4d, 0x50, 0x00, 0x00]),
    });
    expect(gtmp.id).toBe('gtmp');
    expect(gtmp.evidence).toBe('E3');
    expect(gtmp.matchedBy).toBe('magic+ext');

    const gtdt = classifyFile({
      path: 'db/sample.dat',
      headBytes: new Uint8Array([0x47, 0x54, 0x44, 0x54, 0x6c, 0x00, 0x3e, 0x00]),
    });
    expect(gtdt.id).toBe('gtdt');
    expect(gtdt.evidence).toBe('E3');
    expect(gtdt.matchedBy).toBe('magic');

    const wsdb = classifyFile({
      path: 'db/sample_unistrdb.dat',
      headBytes: new Uint8Array([0x10, 0x00, 0x00, 0x00, 0x57, 0x53, 0x44, 0x42, 0x01, 0x00]),
    });
    expect(wsdb.id).toBe('wsdb');
    expect(wsdb.evidence).toBe('E3');
    expect(wsdb.matchedBy).toBe('magic');

    const cdo = classifyFile({
      path: 'cars/sample.cdo',
      headBytes: new Uint8Array([0x47, 0x54, 0x02, 0x00]),
    });
    expect(cdo.id).toBe('cdo');
    expect(cdo.evidence).toBe('E3');
    expect(cdo.matchedBy).toBe('magic+ext');

    const tro = classifyFile({
      path: 'crsobj/sample.tro',
      headBytes: new Uint8Array([
        0x40, 0x28, 0x23, 0x29, 0x47, 0x54, 0x2d, 0x50, 0x53, 0x00, 0x00, 0x00,
      ]),
    });
    expect(tro.id).toBe('tro');
    expect(tro.evidence).toBe('E3');
    expect(tro.matchedBy).toBe('magic+ext');

    // Also test timCount === 16 (0x10), which collides at byte 0 with TIM magic unless magicOffset: 4 wins.
    const trpCount16 = classifyFile({
      path: 'crsobj/sample.trp',
      headBytes: new Uint8Array([
        0x10, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00,
      ]),
    });
    expect(trpCount16.id).toBe('trp');
    expect(trpCount16.evidence).toBe('E3');
    expect(trpCount16.matchedBy).toBe('magic+ext');

    const bsp = classifyFile({
      path: 'bgsobj/sample.bsp',
      headBytes: new Uint8Array([
        0x03, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00,
      ]),
    });
    expect(bsp.id).toBe('trp');
    expect(bsp.evidence).toBe('E3');
    expect(bsp.matchedBy).toBe('magic+ext');

    const bso = classifyFile({
      path: 'bgsobj/sample.bso',
      headBytes: new Uint8Array([0x42, 0x47, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    });
    expect(bso.id).toBe('bso');
    expect(bso.evidence).toBe('E2');
    expect(bso.matchedBy).toBe('magic+ext');

    const engn = classifyFile({
      path: 'engine/sample.es',
      headBytes: new Uint8Array([0x45, 0x4e, 0x47, 0x4e, 0x00, 0x00, 0x00, 0x00]),
    });
    expect(engn.id).toBe('engn');
    expect(engn.evidence).toBe('E3');
    expect(engn.matchedBy).toBe('magic+ext');

    const inst = classifyFile({
      path: 'sound/sample.ins',
      headBytes: new Uint8Array([0x49, 0x4e, 0x53, 0x54, 0x00, 0x00, 0x00, 0x00]),
    });
    expect(inst.id).toBe('inst');
    expect(inst.evidence).toBe('E3');
    expect(inst.matchedBy).toBe('magic+ext');

    const seqg = classifyFile({
      path: 'sound/sample.seq',
      headBytes: new Uint8Array([0x53, 0x45, 0x51, 0x47, 0x00, 0x00, 0x00, 0x00]),
    });
    expect(seqg.id).toBe('seqg');
    expect(seqg.evidence).toBe('E2');
    expect(seqg.matchedBy).toBe('magic+ext');
  });

  it('does not misclassify plain data with misleading .gz extension', () => {
    const fakeGz = classifyFile({
      path: 'cars/fake.gz',
      headBytes: new TextEncoder().encode('PLAIN_TEXT'),
    });
    expect(fakeGz.id).toBe('unknown');
    expect(fakeGz.formatName).toBe('unknown');
    expect(fakeGz.evidence).toBe('E0');
    expect(fakeGz.matchedBy).toBe('none');
  });

  it('classifies extension-only CDP/CNP (magic: null) and falls back to unknown for unrecognized files', () => {
    const cdp = classifyFile({
      path: 'cars/sample.cdp',
      headBytes: new Uint8Array([0x04, 0x00, 0x01, 0x02]),
    });
    expect(cdp.id).toBe('cdp');
    expect(cdp.evidence).toBe('E3');
    expect(cdp.matchedBy).toBe('ext');

    const unknown = classifyFile({
      path: 'cars/mystery.dat',
      headBytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    });
    expect(unknown.id).toBe('unknown');
    expect(unknown.formatName).toBe('unknown');
    expect(unknown.evidence).toBe('E0');
    expect(unknown.matchedBy).toBe('none');

    const empty = classifyFile({});
    expect(empty.formatName).toBe('unknown');
    expect(empty.evidence).toBe('E0');
  });

  it('strips trailing .gz extensions case-insensitively', () => {
    expect(stripGzipExtension('cars/sample.cdo.gz')).toBe('cars/sample.cdo');
    expect(stripGzipExtension('cars/SAMPLE.TIM.GZ')).toBe('cars/SAMPLE.TIM');
    expect(stripGzipExtension('cars/plain.bin')).toBe('cars/plain.bin');
  });
});
