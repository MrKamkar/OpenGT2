import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const MAX_TRACKED_FILE_BYTES = 1_048_576; // 1 MiB

export const FORBIDDEN_EXTENSIONS = Object.freeze([
  '.vol',
  '.bin',
  '.cue',
  '.iso',
  '.img',
  '.chd',
  '.pbp',
  '.cdo',
  '.cno',
  '.cdp',
  '.cnp',
  '.tro',
  '.trp',
  '.vag',
]);

export const FORBIDDEN_DIR_PREFIXES = Object.freeze(['local_assets/', 'dumps/']);

export const REQUIRED_GITIGNORE_RULES = Object.freeze([
  'local_assets/',
  'dumps/',
  '*.vol',
  '*.VOL',
  '*.bin',
  '*.cue',
  '*.iso',
]);

function normalizeRelPath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function findForbiddenExtension(relPath) {
  const lower = relPath.toLowerCase();
  const ext = path.extname(lower);
  if (FORBIDDEN_EXTENSIONS.includes(ext)) {
    return ext;
  }
  if (ext === '.gz') {
    const innerExt = path.extname(lower.slice(0, -3));
    if (FORBIDDEN_EXTENSIONS.includes(innerExt)) {
      return `${innerExt}.gz`;
    }
  }
  return null;
}

/**
 * Checks a list of tracked repository files (`{ path, size }`) against size and
 * proprietary-asset extension/directory policies.
 */
export function checkTrackedFiles(files) {
  const violations = [];

  for (const file of files) {
    const relPath = normalizeRelPath(file.path);
    const lowerPath = relPath.toLowerCase();

    for (const prefix of FORBIDDEN_DIR_PREFIXES) {
      if (lowerPath === prefix.slice(0, -1) || lowerPath.startsWith(prefix)) {
        violations.push({
          rule: 'forbidden-directory',
          path: relPath,
          message: `Tracked file resides inside forbidden proprietary-asset directory "${prefix}".`,
        });
      }
    }

    const forbiddenExt = findForbiddenExtension(relPath);
    if (forbiddenExt !== null) {
      violations.push({
        rule: 'forbidden-extension',
        path: relPath,
        message: `Tracked file uses forbidden binary/game extension "${forbiddenExt}".`,
      });
    }

    if (file.size > MAX_TRACKED_FILE_BYTES) {
      violations.push({
        rule: 'max-file-size',
        path: relPath,
        message: `Tracked file size ${String(file.size)} B exceeds 1 MiB limit (${String(MAX_TRACKED_FILE_BYTES)} B).`,
      });
    }
  }

  return violations;
}

/**
 * Verifies that `.gitignore` contains all mandatory proprietary-asset exclusion rules.
 */
export function checkGitignoreContent(content) {
  const lines = new Set(
    content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')),
  );

  const violations = [];
  for (const requiredRule of REQUIRED_GITIGNORE_RULES) {
    if (!lines.has(requiredRule)) {
      violations.push({
        rule: 'gitignore-policy',
        path: '.gitignore',
        message: `Missing required .gitignore protection rule: "${requiredRule}".`,
      });
    }
  }
  return violations;
}

/**
 * Verifies that `index.html` retains the `<meta name="robots" content="noindex,nofollow">` directive.
 */
export function checkIndexHtmlNoindex(html) {
  const hasMeta =
    /<meta\s+name=["']robots["']\s+content=["']noindex,nofollow["']\s*\/?>/i.test(html) ||
    /<meta\s+content=["']noindex,nofollow["']\s+name=["']robots["']\s*\/?>/i.test(html);

  if (!hasMeta) {
    return [
      {
        rule: 'noindex-html',
        path: 'index.html',
        message: 'Missing required <meta name="robots" content="noindex,nofollow" /> directive in index.html.',
      },
    ];
  }
  return [];
}

/**
 * Verifies that `public/robots.txt` disallows crawling (`User-agent: *` and `Disallow: /`).
 */
export function checkRobotsTxtPolicy(content) {
  const hasUserAgent = /^User-agent:\s*\*\s*$/m.test(content);
  const hasDisallow = /^Disallow:\s*\/\s*$/m.test(content);

  if (!hasUserAgent || !hasDisallow) {
    return [
      {
        rule: 'robots-txt',
        path: 'public/robots.txt',
        message: 'public/robots.txt must contain both "User-agent: *" and "Disallow: /".',
      },
    ];
  }
  return [];
}

/**
 * Runs the complete repository asset-hygiene and publication-policy check against `repoRoot`.
 */
export function runRepositoryHygieneCheck(repoRoot) {
  const rawList = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

  const trackedPaths = rawList.split('\0').filter((entry) => entry.length > 0);
  const trackedFiles = [];
  for (const relPath of trackedPaths) {
    const fullPath = path.join(repoRoot, relPath);
    if (!existsSync(fullPath)) {
      continue;
    }
    const stats = statSync(fullPath);
    if (stats.isFile()) {
      trackedFiles.push({ path: relPath, size: stats.size });
    }
  }

  const violations = [...checkTrackedFiles(trackedFiles)];

  const gitignorePath = path.join(repoRoot, '.gitignore');
  if (!existsSync(gitignorePath)) {
    violations.push({
      rule: 'gitignore-policy',
      path: '.gitignore',
      message: 'Required .gitignore file is missing.',
    });
  } else {
    violations.push(...checkGitignoreContent(readFileSync(gitignorePath, 'utf8')));
  }

  const indexHtmlPath = path.join(repoRoot, 'index.html');
  if (!existsSync(indexHtmlPath)) {
    violations.push({
      rule: 'noindex-html',
      path: 'index.html',
      message: 'Required index.html file is missing.',
    });
  } else {
    violations.push(...checkIndexHtmlNoindex(readFileSync(indexHtmlPath, 'utf8')));
  }

  const robotsPath = path.join(repoRoot, 'public', 'robots.txt');
  if (!existsSync(robotsPath)) {
    violations.push({
      rule: 'robots-txt',
      path: 'public/robots.txt',
      message: 'Required public/robots.txt file is missing.',
    });
  } else {
    violations.push(...checkRobotsTxtPolicy(readFileSync(robotsPath, 'utf8')));
  }

  return {
    ok: violations.length === 0,
    checkedFileCount: trackedFiles.length,
    violations,
  };
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const IS_DIRECT_CLI =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);

if (IS_DIRECT_CLI) {
  const repoRoot = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const result = runRepositoryHygieneCheck(repoRoot);

  if (result.ok) {
    console.log(
      `[check:hygiene] PASS — scanned ${String(result.checkedFileCount)} tracked files (max 1 MiB, 0 forbidden extensions, .gitignore + noindex/robots.txt verified).`,
    );
    process.exit(0);
  } else {
    console.error(
      `[check:hygiene] FAIL — found ${String(result.violations.length)} violation(s) across ${String(result.checkedFileCount)} tracked files:`,
    );
    for (const v of result.violations) {
      console.error(`  - [${v.rule}] ${v.path}: ${v.message}`);
    }
    process.exit(1);
  }
}
