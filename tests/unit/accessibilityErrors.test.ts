import { describe, expect, it } from 'vitest';
import {
  WEBGL2_TROUBLESHOOTING_STEPS,
  WEBGL2_UNSUPPORTED_MESSAGE,
  getWebGL2Diagnostics,
} from '../../src/app/capabilities';
import { describeVolOpenError, diagnoseVolOpenError } from '../../src/app/volArchiveSession';
import {
  VolError,
  classifyVolVariant,
  describeVolVariant,
  isConservativeVolVariant,
  type VolEntry,
} from '../../src/formats/vol';
import {
  LEGAL_HELP_SECTIONS,
  LEGAL_HELP_SUMMARY,
  LEGAL_HELP_TITLE,
} from '../../src/ui/legalHelpModal';

function makeFile(path: string): VolEntry {
  return {
    path,
    kind: 'file',
    address: 0x800,
    size: 64,
    unixTime: 945_000_000,
    isGzip: path.endsWith('.gz'),
  };
}

describe('M12.5 — Accessibility, Error Diagnostics, Conservative Mode & Legal-File Help', () => {
  it('diagnoses every typed VolError code and worker failure into actionable UI guidance', () => {
    const badMagic = diagnoseVolOpenError(new VolError(VolError.BadMagic, 'magic mismatch'));
    expect(badMagic.category).toBe('BadMagic');
    expect(badMagic.title).toContain('Not a Valid GT2.VOL');
    expect(badMagic.summary).toContain('GTFS');
    expect(badMagic.guidance).toMatch(/\.iso/i);
    expect(describeVolOpenError(new VolError(VolError.BadMagic, 'magic mismatch'))).toBe(
      badMagic.summary,
    );

    const truncatedHeader = diagnoseVolOpenError(
      new VolError(VolError.TruncatedHeader, 'only 4 bytes'),
    );
    expect(truncatedHeader.category).toBe('TruncatedHeader');
    expect(truncatedHeader.summary).toContain('truncated header');
    expect(truncatedHeader.guidance).toContain('16-byte');

    const badCounts = diagnoseVolOpenError(
      new VolError(VolError.InvalidHeaderCounts, 'files=0 totalEntries=0'),
    );
    expect(badCounts.category).toBe('InvalidHeaderCounts');
    expect(badCounts.summary).toContain('files=0');

    const badOffsets = diagnoseVolOpenError(
      new VolError(VolError.TruncatedOffsetTable, 'eof inside offset table'),
    );
    expect(badOffsets.category).toBe('TruncatedOffsetTable');
    expect(badOffsets.guidance).toContain('offset table');

    const badOffsetCount = diagnoseVolOpenError(
      new VolError(VolError.InvalidOffsetCount, 'invalid count'),
    );
    expect(badOffsetCount.category).toBe('InvalidOffsetCount');

    const badTocBounds = diagnoseVolOpenError(
      new VolError(VolError.InvalidTocBounds, 'toc exceeds size'),
    );
    expect(badTocBounds.category).toBe('InvalidTocBounds');
    expect(badTocBounds.guidance).toContain('TOC');

    const truncatedToc = diagnoseVolOpenError(
      new VolError(VolError.TruncatedToc, 'short toc read'),
    );
    expect(truncatedToc.category).toBe('TruncatedToc');

    const workerErr = diagnoseVolOpenError(
      Object.assign(new Error('module worker blocked'), { name: 'RpcWorkerError' }),
    );
    expect(workerErr.category).toBe('WorkerError');
    expect(workerErr.summary).toContain('module worker blocked');

    const generic = diagnoseVolOpenError(new Error('permission denied'));
    expect(generic.category).toBe('Unknown');
    expect(generic.summary).toContain('permission denied');
  });

  it('provides structured WebGL2 troubleshooting diagnostics with graceful degradation explanation', () => {
    const diag = getWebGL2Diagnostics();
    expect(diag.title).toContain('WebGL2');
    expect(diag.summary).toBe(WEBGL2_UNSUPPORTED_MESSAGE);
    expect(diag.degradationNote).toContain('WebGL2');
    expect(diag.troubleshootingSteps).toEqual(WEBGL2_TROUBLESHOOTING_STEPS);
    expect(diag.troubleshootingSteps.length).toBeGreaterThanOrEqual(3);
  });

  it('activates conservative mode on unknown VOL variants and recognizes valid GT2 layouts', () => {
    const unknown = classifyVolVariant({
      fileCount: 5,
      entryCount: 7,
      entries: [makeFile('custom/data.bin'), makeFile('readme.txt')],
    });
    expect(unknown.variant).toBe('unknown');
    expect(unknown.conservativeMode).toBe(true);
    expect(isConservativeVolVariant(unknown.variant)).toBe(true);
    expect(describeVolVariant(unknown.variant)).toContain('conservative mode');

    const ntscU = classifyVolVariant({
      fileCount: 100,
      entryCount: 120,
      entries: [
        makeFile('carparam/usa_gtmode_data.dat.gz'),
        makeFile('carparam/usa_unistrdb.dat.gz'),
        makeFile('carobj/synth0.cdo.gz'),
        makeFile('crsobj/track0.tro.gz'),
      ],
    });
    expect(ntscU.variant).toBe('gt2-sim-ntsc-u');
    expect(ntscU.conservativeMode).toBe(false);
    expect(isConservativeVolVariant(ntscU.variant)).toBe(false);
    expect(describeVolVariant(ntscU.variant)).toContain('NTSC-U');
  });

  it('legal-file help content contains zero external URLs or ROM/ISO download links', () => {
    const allText = [
      LEGAL_HELP_TITLE,
      LEGAL_HELP_SUMMARY,
      ...LEGAL_HELP_SECTIONS.flatMap((sec) => [
        sec.heading,
        ...sec.paragraphs,
        ...(sec.bullets ?? []),
      ]),
    ].join('\n');

    expect(allText).not.toMatch(/https?:\/\//i);
    expect(allText).not.toMatch(/\bwww\./i);
    expect(allText).toMatch(/Sony Interactive Entertainment/i);
    expect(allText).toMatch(/Polyphony Digital/i);
    expect(allText).toMatch(/zero copyrighted/i);
    expect(allText).toMatch(/GT2\.VOL/);
    expect(allText).toMatch(/PS1 disc/i);
    expect(allText).toMatch(/does not host, link to, or assist in finding ROMs/i);
  });
});
