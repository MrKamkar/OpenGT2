import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_EXTENSIONS,
  MAX_TRACKED_FILE_BYTES,
  REQUIRED_GITIGNORE_RULES,
  checkGitignoreContent,
  checkIndexHtmlNoindex,
  checkRobotsTxtPolicy,
  checkTrackedFiles,
  runRepositoryHygieneCheck,
} from '../../scripts/check-repo-hygiene.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('M12.8 — Repository asset-hygiene & publication-policy guard', () => {
  it('flags files exceeding 1 MiB, forbidden extensions (raw and .gz), and forbidden directories', () => {
    // 1. File size boundary (exact 1 MiB passes, 1 MiB + 1 B fails)
    expect(checkTrackedFiles([{ path: 'docs/ok.md', size: MAX_TRACKED_FILE_BYTES }])).toEqual([]);
    const oversize = checkTrackedFiles([
      { path: 'docs/too_large.dat', size: MAX_TRACKED_FILE_BYTES + 1 },
    ]);
    expect(oversize).toHaveLength(1);
    expect(oversize[0]?.rule).toBe('max-file-size');

    // 2. Every forbidden extension (lowercase, uppercase, and .gz compound)
    for (const ext of FORBIDDEN_EXTENSIONS) {
      const lowerViolations = checkTrackedFiles([{ path: `assets/sample${ext}`, size: 64 }]);
      expect(lowerViolations.some((v) => v.rule === 'forbidden-extension'), ext).toBe(true);

      const upperViolations = checkTrackedFiles([
        { path: `assets/SAMPLE${ext.toUpperCase()}`, size: 64 },
      ]);
      expect(upperViolations.some((v) => v.rule === 'forbidden-extension'), ext).toBe(true);

      const gzViolations = checkTrackedFiles([{ path: `assets/sample${ext}.gz`, size: 64 }]);
      expect(gzViolations.some((v) => v.rule === 'forbidden-extension'), `${ext}.gz`).toBe(true);
    }

    // 3. Forbidden local_assets/ and dumps/ directories
    const dirViolations = checkTrackedFiles([
      { path: 'local_assets/readme.txt', size: 16 },
      { path: 'dumps/note.txt', size: 16 },
    ]);
    expect(dirViolations.map((v) => v.rule)).toEqual([
      'forbidden-directory',
      'forbidden-directory',
    ]);
  });

  it('validates mandatory .gitignore rules, index.html noindex meta, and public/robots.txt', () => {
    const completeGitignore = REQUIRED_GITIGNORE_RULES.join('\n');
    expect(checkGitignoreContent(completeGitignore)).toEqual([]);

    const missingGitignore = checkGitignoreContent('node_modules/\ndist/\n');
    expect(missingGitignore).toHaveLength(REQUIRED_GITIGNORE_RULES.length);
    expect(missingGitignore.every((v) => v.rule === 'gitignore-policy')).toBe(true);

    expect(
      checkIndexHtmlNoindex('<head><meta name="robots" content="noindex,nofollow" /></head>'),
    ).toEqual([]);
    expect(
      checkIndexHtmlNoindex('<head><meta content="noindex,nofollow" name="robots"></head>'),
    ).toEqual([]);
    expect(checkIndexHtmlNoindex('<head><title>OpenGT2</title></head>')).toHaveLength(1);

    expect(checkRobotsTxtPolicy('User-agent: *\nDisallow: /\n')).toEqual([]);
    expect(checkRobotsTxtPolicy('User-agent: *\nAllow: /\n')).toHaveLength(1);
    expect(checkRobotsTxtPolicy('')).toHaveLength(1);
  });

  it('passes cleanly on the actual OpenGT2 repository', () => {
    const report = runRepositoryHygieneCheck(PROJECT_ROOT);
    expect(report.checkedFileCount).toBeGreaterThan(50);
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
  });
});
