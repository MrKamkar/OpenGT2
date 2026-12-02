import { formatEngineSoundId } from '../formats/audio';
import type { VolEntry } from '../formats/vol';

const ENGINE_ES_PATTERN = /^engine\/(\d{5})(?:_([nt])([0-3]))?\.es$/i;
const SOUND_INS_PATTERN = /^sound\/[^/]+\.ins$/i;

export interface EngineSoundBankPaths {
  readonly soundId: number;
  readonly basePath: string | null;
  readonly naPaths: readonly (string | null)[];
  readonly turboPaths: readonly (string | null)[];
}

export interface ResolvedEngineLoadPaths {
  readonly soundId: number;
  readonly basePath: string | null;
  readonly primaryExhaustPath: string | null;
  readonly fallbackExhaustPath: string | null;
}

interface MutableEngineEntry {
  basePath: string | null;
  naPaths: [string | null, string | null, string | null, string | null];
  turboPaths: [string | null, string | null, string | null, string | null];
}

/**
 * Indexes `engine/<5-digit>[_{n|t}{0..3}].es` banks and `sound/*.ins` SFX/instrument banks
 * from `GT2.VOL` TOC entries without hardcoding any proprietary filenames (`M11.7`).
 */
export class AudioAssetIndex {
  private readonly engineById = new Map<number, EngineSoundBankPaths>();
  private readonly instEntries: readonly VolEntry[];

  public constructor(entries: readonly VolEntry[]) {
    const temp = new Map<number, MutableEngineEntry>();
    const instList: VolEntry[] = [];

    for (const entry of entries) {
      if (entry.kind !== 'file') {
        continue;
      }

      const esMatch = ENGINE_ES_PATTERN.exec(entry.path);
      if (esMatch !== null) {
        const idNum = Number(esMatch[1]);
        const aspiration = esMatch[2]?.toLowerCase();
        const stageRaw = esMatch[3];
        let bucket = temp.get(idNum);
        if (bucket === undefined) {
          bucket = {
            basePath: null,
            naPaths: [null, null, null, null],
            turboPaths: [null, null, null, null],
          };
          temp.set(idNum, bucket);
        }
        if (aspiration === undefined) {
          bucket.basePath = entry.path;
        } else if (stageRaw !== undefined) {
          const stage = Number(stageRaw);
          if (stage >= 0 && stage <= 3) {
            if (aspiration === 'n') {
              bucket.naPaths[stage] = entry.path;
            } else {
              bucket.turboPaths[stage] = entry.path;
            }
          }
        }
        continue;
      }

      if (SOUND_INS_PATTERN.test(entry.path)) {
        instList.push(entry);
      }
    }

    for (const [soundId, bucket] of temp.entries()) {
      this.engineById.set(soundId, {
        soundId,
        basePath: bucket.basePath,
        naPaths: [...bucket.naPaths],
        turboPaths: [...bucket.turboPaths],
      });
    }

    // Sort .ins entries ascending by size so small SFX banks are inspected before large music banks.
    instList.sort((a, b) => a.size - b.size);
    this.instEntries = instList;
  }

  public get engineBankCount(): number {
    return this.engineById.size;
  }

  public get instBankCount(): number {
    return this.instEntries.length;
  }

  public getEngineBankPaths(soundId: number): EngineSoundBankPaths | null {
    return this.engineById.get(soundId) ?? null;
  }

  /**
   * Resolves `base` + primary/fallback stock exhaust paths for `soundId` (`CarEngineData[+0x0A]`)
   * and stock aspiration (`CarData.turboPart > 0`).
   */
  public resolveEngineLoadPaths(
    soundId: number,
    isStockTurbo: boolean,
  ): ResolvedEngineLoadPaths {
    const entry = this.engineById.get(soundId);
    if (entry === undefined) {
      return {
        soundId,
        basePath: null,
        primaryExhaustPath: null,
        fallbackExhaustPath: null,
      };
    }

    const preferredList = isStockTurbo ? entry.turboPaths : entry.naPaths;
    const altList = isStockTurbo ? entry.naPaths : entry.turboPaths;

    const primaryExhaustPath = preferredList[0] ?? altList[0] ?? null;
    const fallbackExhaustPath = preferredList[1] ?? altList[0] ?? null;

    return {
      soundId,
      basePath: entry.basePath,
      primaryExhaustPath,
      fallbackExhaustPath:
        fallbackExhaustPath !== primaryExhaustPath ? fallbackExhaustPath : null,
    };
  }

  /** Lists all `sound/*.ins` candidate entries sorted ascending by byte size. */
  public listInstBankEntries(): readonly VolEntry[] {
    return this.instEntries;
  }

  public hasEngineSoundId(soundId: number): boolean {
    const key = Number(formatEngineSoundId(soundId));
    return this.engineById.has(key);
  }
}
