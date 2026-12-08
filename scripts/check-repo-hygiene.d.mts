export const MAX_TRACKED_FILE_BYTES: number;
export const FORBIDDEN_EXTENSIONS: readonly string[];
export const FORBIDDEN_DIR_PREFIXES: readonly string[];
export const REQUIRED_GITIGNORE_RULES: readonly string[];

export interface TrackedFileRecord {
  readonly path: string;
  readonly size: number;
}

export type HygieneRuleId =
  | 'max-file-size'
  | 'forbidden-extension'
  | 'forbidden-directory'
  | 'gitignore-policy'
  | 'noindex-html'
  | 'robots-txt';

export interface HygieneViolation {
  readonly rule: HygieneRuleId;
  readonly path: string;
  readonly message: string;
}

export interface RepositoryHygieneReport {
  readonly ok: boolean;
  readonly checkedFileCount: number;
  readonly violations: readonly HygieneViolation[];
}

export function checkTrackedFiles(files: readonly TrackedFileRecord[]): HygieneViolation[];
export function checkGitignoreContent(content: string): HygieneViolation[];
export function checkIndexHtmlNoindex(html: string): HygieneViolation[];
export function checkRobotsTxtPolicy(content: string): HygieneViolation[];
export function runRepositoryHygieneCheck(repoRoot: string): RepositoryHygieneReport;
