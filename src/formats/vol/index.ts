export { parseVolHeader, type VolHeader } from './header';
export { parseVolOffsets, splitOffset, type SplitOffset } from './offsets';
export { resolveVolSizes, type VolEntriesResult } from './sizes';
export { computeTocBounds, parseVolToc, type RawTocEntry, type VolTocBounds } from './toc';
export { buildVolTree, type ResolvedTocEntry } from './tree';
export {
  KNOWN_VOL_VARIANTS,
  VERIFIED_PAL_MULTI5_ENTRY_COUNT,
  VERIFIED_PAL_MULTI5_FILE_COUNT,
  classifyVolVariant,
  describeVolVariant,
  detectVolVariant,
  isConservativeVolVariant,
  type KnownVolVariantId,
  type KnownVolVariantSpec,
  type VolVariantClassification,
  type VolVariantConfidence,
  type VolVariantDetectionInput,
  type VolVariantId,
} from './variant';
export { VolReader, type VolReaderOpenOptions } from './VolReader';
export {
  VOL_FLAG_DIRECTORY,
  VOL_FLAG_LAST_ENTRY,
  VOL_HEADER_SIZE,
  VOL_LAST_FILE_FALLBACK_SIZE,
  VOL_MAGIC_BYTES,
  VOL_OFFSET_ADDRESS_MASK,
  VOL_OFFSET_TABLE_START,
  VOL_OFFSET_TAIL_MASK,
  VOL_SECTOR_SIZE,
  VOL_TOC_ENTRY_SIZE,
  VOL_TOC_NAME_LENGTH,
  VolError,
  type VolEntry,
  type VolErrorCode,
  type VolInfo,
} from './types';
