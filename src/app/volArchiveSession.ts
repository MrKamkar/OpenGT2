import type { VolEntry } from '../formats/vol';

/**
 * Helpers for the main-thread side of the `VolReader` worker session (M2.8).
 * Kept DOM-free so they are unit-testable in Node.
 */

export type ListDirFn = (dir: string) => Promise<readonly VolEntry[]>;

/**
 * Collects every entry of an opened archive by breadth-first `list(dir)` calls
 * (one RPC per directory; GT2.VOL has ~21 directories). Never reads file payloads.
 */
export async function loadAllVolEntries(list: ListDirFn): Promise<VolEntry[]> {
  const out: VolEntry[] = [];
  const queue: string[] = [''];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const dir = queue.shift();
    if (dir === undefined || visited.has(dir)) {
      continue;
    }
    visited.add(dir);
    const children = await list(dir);
    for (const child of children) {
      out.push(child);
      if (child.kind === 'dir' && !visited.has(child.path)) {
        queue.push(child.path);
      }
    }
  }
  return out;
}

interface ErrorLike {
  readonly name?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
}

function readErrorField(error: unknown, field: keyof ErrorLike): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const value = (error as ErrorLike)[field];
  return typeof value === 'string' ? value : undefined;
}

export function errorMessageOf(error: unknown): string {
  return readErrorField(error, 'message') ?? (typeof error === 'string' ? error : String(error));
}

export function isAbortLikeError(error: unknown): boolean {
  return readErrorField(error, 'name') === 'AbortError';
}

const VOL_STRUCTURE_ERROR_CODES: ReadonlySet<string> = new Set([
  'InvalidHeaderCounts',
  'TruncatedOffsetTable',
  'InvalidOffsetCount',
  'InvalidTocBounds',
  'TruncatedToc',
]);

export type VolOpenErrorCategory =
  | 'BadMagic'
  | 'TruncatedHeader'
  | 'InvalidHeaderCounts'
  | 'TruncatedOffsetTable'
  | 'InvalidOffsetCount'
  | 'InvalidTocBounds'
  | 'TruncatedToc'
  | 'WorkerError'
  | 'Unknown';

export interface VolOpenErrorDiagnosis {
  readonly category: VolOpenErrorCategory;
  readonly title: string;
  readonly summary: string;
  readonly detail: string | null;
  readonly guidance: string;
}

/**
 * Produces a structured, actionable UI error diagnosis for failures raised while opening
 * a local `GT2.VOL` archive (including typed `VolError` codes propagated across Worker RPC).
 */
export function diagnoseVolOpenError(error: unknown): VolOpenErrorDiagnosis {
  const name = readErrorField(error, 'name');
  const code = readErrorField(error, 'code');
  const message = errorMessageOf(error);

  if (name === 'VolError' && code === 'BadMagic') {
    return {
      category: 'BadMagic',
      title: 'Not a Valid GT2.VOL Archive',
      summary:
        'Selected file is not a GT2.VOL archive (missing "GTFS\\0\\0\\0\\0" header). Select a valid GT2.VOL file.',
      detail: message,
      guidance:
        'Make sure you extracted GT2.VOL directly from the PS1 disc filesystem rather than selecting a raw .bin/.iso/.cue disc image or renaming another file.',
    };
  }

  if (name === 'VolError' && code === 'TruncatedHeader') {
    return {
      category: 'TruncatedHeader',
      title: 'Archive Header Truncated',
      summary: 'File is too small to be a GT2.VOL archive (truncated header).',
      detail: message,
      guidance:
        'The selected file is shorter than the 16-byte GTFS header. Re-copy GT2.VOL completely from your disc and try again.',
    };
  }

  if (name === 'VolError' && code === 'InvalidHeaderCounts') {
    return {
      category: 'InvalidHeaderCounts',
      title: 'Invalid GT2.VOL Header Counts',
      summary: `GT2.VOL archive is corrupted or uses an unsupported layout: ${message}`,
      detail: message,
      guidance:
        'Header file/entry counters failed GTFS invariants. Verify the file dump integrity or choose another GT2.VOL archive.',
    };
  }

  if (name === 'VolError' && (code === 'TruncatedOffsetTable' || code === 'InvalidOffsetCount')) {
    return {
      category: code,
      title: 'Corrupted or Truncated Offset Table',
      summary: `GT2.VOL archive is corrupted or uses an unsupported layout: ${message}`,
      detail: message,
      guidance:
        'The sector offset table ended unexpectedly or had invalid bounds. Re-dump GT2.VOL from your original disc and verify its file size.',
    };
  }

  if (name === 'VolError' && (code === 'InvalidTocBounds' || code === 'TruncatedToc')) {
    return {
      category: code,
      title: 'Corrupted or Truncated Table of Contents (TOC)',
      summary: `GT2.VOL archive is corrupted or uses an unsupported layout: ${message}`,
      detail: message,
      guidance:
        'The archive TOC directory could not be read completely. Your file may be partially copied or damaged — re-copy GT2.VOL and choose the file again.',
    };
  }

  if (name === 'VolError' && code !== undefined && VOL_STRUCTURE_ERROR_CODES.has(code)) {
    return {
      category: 'Unknown',
      title: 'Corrupted or Unsupported GT2.VOL Structure',
      summary: `GT2.VOL archive is corrupted or uses an unsupported layout: ${message}`,
      detail: message,
      guidance: 'Verify that the file is an unmodified GT2.VOL dump and choose another file.',
    };
  }

  if (name === 'RpcWorkerError') {
    return {
      category: 'WorkerError',
      title: 'Archive Worker Thread Failed',
      summary: `Failed to start archive worker thread: ${message}`,
      detail: message,
      guidance:
        'Reload the page or verify that module Web Workers are permitted by your browser privacy settings.',
    };
  }

  return {
    category: 'Unknown',
    title: 'Unable to Open Archive',
    summary: `Failed to open archive: ${message}`,
    detail: message,
    guidance: 'Verify file read permissions and choose a valid local GT2.VOL archive.',
  };
}

/**
 * Maps errors from `VolReader.open()` (local `VolError` or worker `RpcError` preserving
 * `name`/`code`) to a readable UI error message.
 */
export function describeVolOpenError(error: unknown): string {
  return diagnoseVolOpenError(error).summary;
}
