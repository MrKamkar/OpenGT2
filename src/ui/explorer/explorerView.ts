import { isAbortLikeError, type VolOpenErrorDiagnosis } from '../../app/volArchiveSession';
import {
  findGtdbEntries,
  pairGtdbRegionVariants,
} from '../../formats/gtdb';
import {
  REGISTRY_HEAD_PROBE_BYTES,
  classifyFile,
} from '../../formats/registry';
import {
  describeVolVariant,
  isConservativeVolVariant,
  type VolEntry,
  type VolInfo,
} from '../../formats/vol';
import { parseHexHash } from '../../tools/hexview';
import {
  type CarCatalogPanelHandle,
  type LoadCarCatalogFn,
  mountCarCatalogPanel,
} from '../carCatalog';
import {
  type ImageDecoderService,
  type ThumbnailGalleryHandle,
  mountImageViewerPanel,
  mountThumbnailGalleryPanel,
  shouldAutoPreviewEntry,
} from '../imageViewer';
import { type HexDataSource, mountHexViewPanel } from '../tools/hexViewPanel';
import { type ScanEntryFn, mountScannerPanel } from '../tools/scannerPanel';
import { mountAnalyzerPanel } from '../tools/analyzerPanel';
import { mountBlindImagePanel } from '../tools/blindImagePanel';
import { mountEvidencePackPanel } from '../tools/evidencePackPanel';
import { mountStructViewPanel } from '../tools/structViewPanel';
import {
  ALL_FILES_SCOPE,
  type ExplorerIndex,
  type ExplorerScope,
  type IndexedVolEntry,
  ROOT_SCOPE,
  buildExplorerIndex,
  flattenDirTree,
  isRootScope,
  normalizeSearchQuery,
  parentScopeOf,
  queryExplorer,
} from './explorerModel';
import {
  buildDecompressedDownloadFilename,
  buildHexPreviewHash,
  buildRawDownloadFilename,
  describeFileActionError,
  triggerLocalBlobDownload,
} from './fileActions';
import { UNKNOWN_VALUE_LABEL, formatByteSize, formatBytesExact, formatUnixTimeUtc } from './formatters';
import { LazyStatCache, type StatFn } from './lazyStatCache';
import { computeVirtualRange } from './virtualRange';

/** Fixed row height in CSS pixels (must match `.ogt2-vlist-row` in styles.css). */
export const EXPLORER_ROW_HEIGHT = 28;
/** Rows rendered above/below the visible window. */
export const EXPLORER_OVERSCAN = 8;
/** Fallback viewport height when layout is not measurable yet (matches CSS list height). */
const EXPLORER_FALLBACK_VIEWPORT = 392;
/** Debounce before visible rows are probed with `stat()` (avoids spamming during fast scroll). */
const STAT_VISIBILITY_DEBOUNCE_MS = 60;

export interface ArchiveExplorerSource extends HexDataSource {
  readonly stat: StatFn;
  readonly readRaw: (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
  readonly readDecompressed: (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
  readonly scanEntry?: ScanEntryFn;
  readonly imageDecoder?: ImageDecoderService;
  readonly loadCarCatalog?: LoadCarCatalogFn;
}

export interface ArchivePanelHandle {
  showLoading(fileName: string): void;
  showError(error: string | VolOpenErrorDiagnosis): void;
  showArchive(info: VolInfo, entries: readonly VolEntry[], source: ArchiveExplorerSource): void;
  clear(): void;
  dispose(): void;
}

export interface ArchivePanelOptions {
  readonly container: HTMLElement;
  /** Invoked whenever the panel switches between empty and non-empty content. */
  readonly onVisibilityChange?: (visible: boolean, state: ArchivePanelState) => void;
  /** Invoked when the user clicks "Choose Another File" from an archive error state (`M12.5`). */
  readonly onChooseAnotherFile?: () => void;
  /** Invoked when the user clicks "How to obtain GT2.VOL legally" from an archive error state (`M12.5`). */
  readonly onOpenLegalHelp?: () => void;
}

export type ArchivePanelState = 'empty' | 'loading' | 'error' | 'ready';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function appendMetaRow(list: HTMLDListElement, term: string, value: string, testId?: string): HTMLElement {
  const dt = el('dt', undefined, term);
  const dd = el('dd', undefined, value);
  if (testId !== undefined) {
    dd.dataset['testid'] = testId;
  }
  list.append(dt, dd);
  return dd;
}

interface ExplorerController {
  dispose(): void;
}

function describeScope(scope: ExplorerScope): string {
  if (scope.kind === 'all') {
    return 'All Files';
  }
  return scope.path.length === 0 ? '/' : `/${scope.path}`;
}

function scopesEqual(a: ExplorerScope, b: ExplorerScope): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  return a.kind === 'all' || (b.kind === 'dir' && a.path === b.path);
}

function mountExplorer(
  host: HTMLElement,
  info: VolInfo,
  entries: readonly VolEntry[],
  source: ArchiveExplorerSource,
): ExplorerController {
  const index: ExplorerIndex = buildExplorerIndex(entries);
  const entryByPath = new Map<string, IndexedVolEntry>(
    index.entries.map((item) => [item.entry.path, item] as const),
  );
  let scope: ExplorerScope = ROOT_SCOPE;
  let query = '';
  let rows: readonly IndexedVolEntry[] = queryExplorer(index, scope, query);
  let selectedPath: string | null = null;
  let actionBusy: 'raw' | 'decompressed' | null = null;
  let actionFeedback: { readonly kind: 'ok' | 'error'; readonly message: string } | null = null;
  let actionController: AbortController | null = null;
  const headProbeCache = new Map<string, Uint8Array>();
  let renderedPaths = new Set<string>();
  let renderFrame: number | null = null;
  let statTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const cancelActiveAction = (): void => {
    if (actionController !== null) {
      actionController.abort();
      actionController = null;
    }
    actionBusy = null;
  };

  // ----- Unknown Variant Conservative-Mode Banner (§4.5 / M12.5) -------------------------------
  const conservativeMode = isConservativeVolVariant(info.variant);
  let variantBanner: HTMLElement | null = null;
  if (conservativeMode) {
    variantBanner = el('aside', 'ogt2-variant-banner');
    variantBanner.dataset['testid'] = 'vol-variant-warning';
    variantBanner.setAttribute('role', 'status');
    variantBanner.setAttribute('aria-live', 'polite');

    const bannerTitle = el(
      'p',
      'ogt2-variant-banner-title',
      'Unrecognized GT2.VOL Variant — Conservative Mode Active',
    );
    const bannerBody = el(
      'p',
      'ogt2-variant-banner-text',
      'This archive does not match a verified Gran Turismo 2 disc layout. File Explorer and Research Tools (Hex View, Signature Scanner, Entropy/Stride Analyzer, Struct View, Blind Image, Evidence Pack) remain fully available, while unverified 3D Car/Track/Drive modes remain guarded.',
    );
    variantBanner.append(bannerTitle, bannerBody);
  }

  // ----- Summary -------------------------------------------------------------------------------
  const summary = el('div', 'ogt2-archive-summary');
  summary.dataset['testid'] = 'archive-summary';
  const summaryList = el('dl', 'ogt2-meta-list ogt2-archive-meta');
  appendMetaRow(summaryList, 'Variant', describeVolVariant(info.variant), 'vol-variant');
  appendMetaRow(summaryList, 'Files (header)', String(info.fileCount), 'vol-file-count');
  appendMetaRow(summaryList, 'TOC entries (header)', String(info.entryCount), 'vol-entry-count');
  appendMetaRow(summaryList, 'Listed files', String(index.fileCount), 'vol-listed-files');
  appendMetaRow(summaryList, 'Directories', String(index.dirCount), 'vol-dir-count');
  appendMetaRow(
    summaryList,
    'Consistency warnings',
    info.warnings.length === 0 ? 'none' : String(info.warnings.length),
    'vol-warning-count',
  );
  summary.append(summaryList);
  if (info.warnings.length > 0) {
    const warningList = el('ul', 'ogt2-archive-warnings');
    warningList.dataset['testid'] = 'vol-warnings';
    for (const warning of info.warnings) {
      warningList.append(el('li', undefined, warning));
    }
    summary.append(warningList);
  }

  // ----- Tree ----------------------------------------------------------------------------------
  const tree = el('nav', 'ogt2-explorer-tree');
  tree.dataset['testid'] = 'explorer-tree';
  tree.setAttribute('aria-label', 'Archive directory tree');

  const treeButtons: { readonly scope: ExplorerScope; readonly button: HTMLButtonElement }[] = [];
  const addTreeButton = (target: ExplorerScope, label: string, count: number, depth: number, testId: string): void => {
    const button = el('button', 'ogt2-tree-item');
    button.type = 'button';
    button.dataset['testid'] = testId;
    if (target.kind === 'dir') {
      button.dataset['path'] = target.path;
    }
    button.style.paddingLeft = `${String(8 + depth * 14)}px`;
    const name = el('span', 'ogt2-tree-name', label);
    const badge = el('span', 'ogt2-tree-count', String(count));
    button.append(name, badge);
    button.title = target.kind === 'dir' ? describeScope(target) : label;
    button.addEventListener('click', () => {
      navigate(target);
    });
    treeButtons.push({ scope: target, button });
    tree.append(button);
  };

  addTreeButton(ALL_FILES_SCOPE, 'All Files', index.fileCount, 0, 'tree-all');
  for (const node of flattenDirTree(index.tree)) {
    addTreeButton(
      { kind: 'dir', path: node.path },
      node.path.length === 0 ? '/ (root)' : node.name,
      node.totalFileCount,
      node.depth,
      'tree-dir',
    );
  }

  // ----- Toolbar -------------------------------------------------------------------------------
  const main = el('div', 'ogt2-explorer-main');
  const toolbar = el('div', 'ogt2-explorer-toolbar');

  const upButton = el('button', 'ogt2-button ogt2-button-subtle', '↑ Up');
  upButton.type = 'button';
  upButton.dataset['testid'] = 'explorer-up';
  upButton.addEventListener('click', () => {
    navigate(parentScopeOf(scope));
  });

  const scopeLabel = el('span', 'ogt2-explorer-scope');
  scopeLabel.dataset['testid'] = 'explorer-scope';

  const searchInput = el('input', 'ogt2-explorer-search');
  searchInput.id = 'ogt2-explorer-search';
  searchInput.name = 'explorerSearch';
  searchInput.type = 'search';
  searchInput.dataset['testid'] = 'explorer-search';
  searchInput.placeholder = 'Search by name or path…';
  searchInput.setAttribute('aria-label', 'Search archive by name or path');
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;

  const countLabel = el('span', 'ogt2-explorer-count');
  countLabel.dataset['testid'] = 'explorer-count';
  countLabel.setAttribute('aria-live', 'polite');

  let viewMode: 'list' | 'gallery' = 'list';
  let viewListButton: HTMLButtonElement | null = null;
  let viewGalleryButton: HTMLButtonElement | null = null;

  toolbar.append(upButton, scopeLabel, searchInput, countLabel);
  if (source.imageDecoder !== undefined) {
    const viewSwitch = el('div', 'ogt2-hex-mode-group');
    viewListButton = el('button', 'ogt2-button ogt2-button-subtle is-active', 'List');
    viewListButton.type = 'button';
    viewListButton.dataset['testid'] = 'explorer-view-list';
    viewListButton.setAttribute('aria-pressed', 'true');

    viewGalleryButton = el('button', 'ogt2-button ogt2-button-subtle', 'Thumbnail Gallery');
    viewGalleryButton.type = 'button';
    viewGalleryButton.dataset['testid'] = 'explorer-view-gallery';
    viewGalleryButton.setAttribute('aria-pressed', 'false');

    viewSwitch.append(viewListButton, viewGalleryButton);
    toolbar.append(viewSwitch);
  }

  // ----- Virtualized list ----------------------------------------------------------------------
  const listScroll = el('div', 'ogt2-vlist-scroll');
  const listTable = el('div', 'ogt2-vlist-table');

  const header = el('div', 'ogt2-vlist-header');
  header.setAttribute('aria-hidden', 'true');
  header.append(
    el('span', 'ogt2-col-name', 'Name'),
    el('span', 'ogt2-col-size', 'Size'),
    el('span', 'ogt2-col-date', 'Date (UTC)'),
    el('span', 'ogt2-col-gzip', 'gzip'),
  );

  const list = el('div', 'ogt2-vlist');
  list.dataset['testid'] = 'explorer-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Archive files and directories');
  list.tabIndex = 0;

  const spacer = el('div', 'ogt2-vlist-spacer');
  const rowsLayer = el('div', 'ogt2-vlist-rows');
  spacer.append(rowsLayer);
  const emptyMessage = el('p', 'ogt2-vlist-empty', 'No entries to display.');
  emptyMessage.dataset['testid'] = 'explorer-empty';
  emptyMessage.hidden = true;
  list.append(spacer, emptyMessage);
  listTable.append(header, list);
  listScroll.append(listTable);

  const galleryMount = el('div', 'ogt2-gallery-mount');
  galleryMount.hidden = true;

  // ----- Details & Workbench -------------------------------------------------------------------
  const details = el('section', 'ogt2-explorer-details');
  details.dataset['testid'] = 'explorer-details';
  details.setAttribute('aria-live', 'polite');

  const workbench = el('div', 'ogt2-workbench');
  workbench.dataset['testid'] = 'research-workbench';

  main.append(toolbar, listScroll, galleryMount, details, workbench);

  const layout = el('div', 'ogt2-explorer');
  layout.append(tree, main);

  const carVariants =
    source.loadCarCatalog !== undefined ? pairGtdbRegionVariants(findGtdbEntries(entries)) : [];
  let carCatalogPanel: CarCatalogPanelHandle | null = null;
  let carCatalogMount: HTMLElement | null = null;
  let switchArchiveTab: ((tab: 'explorer' | 'cars') => void) | null = null;

  if (carVariants.length > 0 && source.loadCarCatalog !== undefined) {
    const tabBar = el('div', 'ogt2-archive-tabs');
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', 'GT2.VOL archive views');

    const explorerTabBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'VOL Explorer');
    explorerTabBtn.type = 'button';
    explorerTabBtn.dataset['testid'] = 'archive-tab-explorer';
    explorerTabBtn.setAttribute('role', 'tab');
    explorerTabBtn.setAttribute('aria-selected', 'true');

    const carsTabBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Car Catalog');
    carsTabBtn.type = 'button';
    carsTabBtn.dataset['testid'] = 'archive-tab-cars';
    carsTabBtn.setAttribute('role', 'tab');
    carsTabBtn.setAttribute('aria-selected', 'false');

    tabBar.append(explorerTabBtn, carsTabBtn);

    carCatalogMount = el('div', 'ogt2-car-catalog-mount');
    carCatalogMount.hidden = true;
    carCatalogPanel = mountCarCatalogPanel({
      container: carCatalogMount,
      variants: carVariants,
      loadCarCatalog: source.loadCarCatalog,
    });

    switchArchiveTab = (tab: 'explorer' | 'cars'): void => {
      const showCars = tab === 'cars';
      layout.hidden = showCars;
      if (carCatalogMount !== null) {
        carCatalogMount.hidden = !showCars;
      }
      explorerTabBtn.classList.toggle('is-active', !showCars);
      explorerTabBtn.setAttribute('aria-selected', String(!showCars));
      carsTabBtn.classList.toggle('is-active', showCars);
      carsTabBtn.setAttribute('aria-selected', String(showCars));
      if (showCars) {
        carCatalogPanel?.activate();
      }
    };

    explorerTabBtn.addEventListener('click', () => {
      switchArchiveTab?.('explorer');
    });
    carsTabBtn.addEventListener('click', () => {
      switchArchiveTab?.('cars');
    });

    if (variantBanner !== null) {
      host.append(variantBanner);
    }
    host.append(summary, tabBar, layout, carCatalogMount);
  } else {
    if (variantBanner !== null) {
      host.append(variantBanner);
    }
    host.append(summary, layout);
  }

  // ----- Lazy stat -----------------------------------------------------------------------------
  const scheduleRender = (): void => {
    if (disposed || renderFrame !== null) {
      return;
    }
    renderFrame = requestAnimationFrame(() => {
      renderFrame = null;
      renderRows();
    });
  };

  const statCache = new LazyStatCache({
    stat: source.stat,
    onUpdate(path: string): void {
      if (renderedPaths.has(path)) {
        scheduleRender();
      }
      if (path === selectedPath) {
        renderDetails();
      }
    },
  });

  const gzipCellContent = (path: string): { readonly text: string; readonly title: string; readonly state: string } => {
    switch (statCache.getGzipState(path)) {
      case 'gzip':
        return { text: 'gzip', title: 'gzip 1F 8B signature verified', state: 'gzip' };
      case 'plain':
        return { text: UNKNOWN_VALUE_LABEL, title: 'No gzip signature (1F 8B)', state: 'plain' };
      case 'error':
        return { text: '?', title: 'Failed to probe signature', state: 'error' };
      case 'pending':
      case 'unknown':
        return { text: '…', title: 'Probing signature on display', state: 'unknown' };
    }
  };

  const queueVisibleStats = (paths: readonly string[]): void => {
    if (statTimer !== null) {
      clearTimeout(statTimer);
    }
    statTimer = setTimeout(() => {
      statTimer = null;
      if (!disposed) {
        statCache.setVisible(paths);
      }
    }, STAT_VISIBILITY_DEBOUNCE_MS);
  };

  // ----- Rendering -----------------------------------------------------------------------------
  const showFullPath = (): boolean => scope.kind === 'all' || normalizeSearchQuery(query).length > 0;

  const buildRow = (item: IndexedVolEntry, rowIndex: number): HTMLElement => {
    const entry = item.entry;
    const row = el('div', entry.kind === 'dir' ? 'ogt2-vlist-row is-dir' : 'ogt2-vlist-row');
    row.dataset['testid'] = 'explorer-row';
    row.dataset['path'] = entry.path;
    row.dataset['kind'] = entry.kind;
    row.dataset['index'] = String(rowIndex);
    row.setAttribute('role', 'option');
    const isSelected = entry.path === selectedPath;
    row.setAttribute('aria-selected', String(isSelected));
    if (isSelected) {
      row.classList.add('is-selected');
    }

    const nameCell = el('span', 'ogt2-col-name');
    if (entry.kind === 'dir') {
      nameCell.append(el('span', 'ogt2-kind-badge', 'DIR'));
    }
    const label = showFullPath() ? entry.path : item.name;
    nameCell.append(el('span', 'ogt2-row-label', label));
    nameCell.title = entry.path;

    const sizeCell = el('span', 'ogt2-col-size');
    const dateCell = el('span', 'ogt2-col-date', formatUnixTimeUtc(entry.unixTime));
    const gzipCell = el('span', 'ogt2-col-gzip');
    if (entry.kind === 'file') {
      sizeCell.textContent = formatByteSize(entry.size);
      sizeCell.title = formatBytesExact(entry.size);
      const gz = gzipCellContent(entry.path);
      gzipCell.textContent = gz.text;
      gzipCell.title = gz.title;
      gzipCell.dataset['gzip'] = gz.state;
    }

    row.append(nameCell, sizeCell, dateCell, gzipCell);
    return row;
  };

  function renderRows(): void {
    if (disposed) {
      return;
    }
    const viewportHeight = list.clientHeight > 0 ? list.clientHeight : EXPLORER_FALLBACK_VIEWPORT;
    const range = computeVirtualRange({
      scrollTop: list.scrollTop,
      viewportHeight,
      rowHeight: EXPLORER_ROW_HEIGHT,
      rowCount: rows.length,
      overscan: EXPLORER_OVERSCAN,
    });

    spacer.style.height = `${String(range.totalHeight)}px`;
    rowsLayer.style.transform = `translateY(${String(range.offsetTop)}px)`;

    const fragment = document.createDocumentFragment();
    const nextRendered = new Set<string>();
    const visibleFiles: string[] = [];
    for (let i = range.start; i < range.end; i += 1) {
      const item = rows[i];
      if (item === undefined) {
        continue;
      }
      fragment.append(buildRow(item, i));
      nextRendered.add(item.entry.path);
      if (item.entry.kind === 'file') {
        visibleFiles.push(item.entry.path);
      }
    }
    rowsLayer.replaceChildren(fragment);
    renderedPaths = nextRendered;
    list.dataset['rangeStart'] = String(range.start);
    list.dataset['rangeEnd'] = String(range.end);
    emptyMessage.hidden = rows.length > 0;
    queueVisibleStats(visibleFiles);
  }

  function renderToolbar(): void {
    scopeLabel.textContent = describeScope(scope);
    scopeLabel.title = describeScope(scope);
    upButton.disabled = isRootScope(scope);
    const noun = normalizeSearchQuery(query).length > 0 ? 'matches' : 'items';
    countLabel.textContent = `${String(rows.length)} ${noun}`;
    countLabel.dataset['count'] = String(rows.length);
    for (const { scope: buttonScope, button } of treeButtons) {
      const active = scopesEqual(buttonScope, scope);
      button.classList.toggle('is-active', active);
      if (active) {
        button.setAttribute('aria-current', 'true');
      } else {
        button.removeAttribute('aria-current');
      }
    }
  }

  const runFileDownload = (mode: 'raw' | 'decompressed', path: string): void => {
    if (disposed || actionBusy !== null) {
      return;
    }
    cancelActiveAction();
    const controller = new AbortController();
    actionController = controller;
    actionBusy = mode;
    actionFeedback = null;
    renderDetails();

    const readPromise =
      mode === 'raw'
        ? source.readRaw(path, controller.signal)
        : source.readDecompressed(path, controller.signal);

    void readPromise
      .then((bytes) => {
        if (disposed || controller.signal.aborted || selectedPath !== path) {
          return;
        }
        const filename =
          mode === 'raw'
            ? buildRawDownloadFilename(path)
            : buildDecompressedDownloadFilename(path);
        triggerLocalBlobDownload(bytes, filename);
        actionFeedback = {
          kind: 'ok',
          message: `Downloaded locally: ${filename} (${formatByteSize(bytes.byteLength)}, ${formatBytesExact(bytes.byteLength)}).`,
        };
      })
      .catch((error: unknown) => {
        if (disposed || controller.signal.aborted || selectedPath !== path || isAbortLikeError(error)) {
          return;
        }
        actionFeedback = {
          kind: 'error',
          message: describeFileActionError(error),
        };
      })
      .finally(() => {
        if (actionController === controller) {
          actionController = null;
          actionBusy = null;
        }
        if (!disposed && selectedPath === path) {
          renderDetails();
        }
      });
  };

  function renderDetails(): void {
    details.replaceChildren();
    const selected = selectedPath === null ? undefined : entryByPath.get(selectedPath);
    if (selected === undefined || selected.entry.kind !== 'file') {
      delete details.dataset['path'];
      details.append(el('p', 'ogt2-status-text', 'Select a file from the list to inspect details.'));
      return;
    }
    const entry = selected.entry;
    details.dataset['path'] = entry.path;
    const title = el('h3', 'ogt2-details-title', selected.name);
    title.dataset['testid'] = 'details-name';
    const meta = el('dl', 'ogt2-meta-list ogt2-details-meta');
    appendMetaRow(meta, 'Path', entry.path, 'details-path');
    appendMetaRow(meta, 'Size', `${formatByteSize(entry.size)} (${formatBytesExact(entry.size)})`, 'details-size');
    appendMetaRow(meta, 'Date (UTC)', formatUnixTimeUtc(entry.unixTime), 'details-date');
    appendMetaRow(meta, 'VOL Offset', `0x${entry.address.toString(16).toUpperCase()}`, 'details-address');
    const gzipState = statCache.getGzipState(entry.path);
    const gzipLabel =
      gzipState === 'gzip'
        ? 'yes (1F 8B signature verified)'
        : gzipState === 'plain'
          ? 'no (verified)'
          : gzipState === 'error'
            ? 'verification failed'
            : 'checking…';
    const gzipValue = appendMetaRow(meta, 'gzip', gzipLabel, 'details-gzip');
    gzipValue.dataset['gzip'] = gzipState;

    const probedHead = headProbeCache.get(entry.path);
    const classification =
      entry.size === 0
        ? classifyFile({ path: entry.path, headBytes: new Uint8Array(0) })
        : probedHead !== undefined
          ? classifyFile({ path: entry.path, headBytes: probedHead })
          : null;
    const formatText =
      classification !== null
        ? `${classification.formatName} [${classification.evidence}]`
        : 'checking…';
    const formatValue = appendMetaRow(meta, 'Format', formatText, 'details-format');
    if (classification !== null) {
      formatValue.dataset['formatId'] = classification.id;
      formatValue.dataset['evidence'] = classification.evidence;
      formatValue.title = classification.notes;
    }

    const actions = el('div', 'ogt2-details-actions');
    actions.dataset['testid'] = 'details-actions';

    if (imageViewerPanel !== null) {
      const imageBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Image Preview');
      imageBtn.type = 'button';
      imageBtn.dataset['testid'] = 'action-image-preview';
      imageBtn.setAttribute('aria-expanded', String(imageViewerPanel.isOpenFor(entry.path)));
      imageBtn.addEventListener('click', () => {
        if (imageViewerPanel.isOpenFor(entry.path)) {
          imageViewerPanel.close();
        } else {
          imageViewerPanel.openEntry(entry);
        }
        renderDetails();
      });
      actions.append(imageBtn);
    }

    const hexButton = el('button', 'ogt2-button ogt2-button-subtle', 'Hex View');
    hexButton.type = 'button';
    hexButton.dataset['testid'] = 'action-hex-preview';
    const isHexOpenForEntry = hexPanel.isOpen() && hexPanel.getCurrentRoute()?.path === entry.path;
    hexButton.setAttribute('aria-expanded', String(isHexOpenForEntry));
    hexButton.addEventListener('click', () => {
      if (hexPanel.isOpen() && hexPanel.getCurrentRoute()?.path === entry.path) {
        hexPanel.close();
        if (parseHexHash(window.location.hash) !== null) {
          window.location.hash = '';
        }
        renderDetails();
        return;
      }
      const nextHash = buildHexPreviewHash(entry.path, 0);
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      }
      hexPanel.open({ path: entry.path, offset: 0, mode: 'raw' });
      renderDetails();
    });

    const downloadRawButton = el(
      'button',
      'ogt2-button ogt2-button-subtle',
      actionBusy === 'raw' ? 'Downloading raw…' : 'Download Raw',
    );
    downloadRawButton.type = 'button';
    downloadRawButton.dataset['testid'] = 'action-download-raw';
    downloadRawButton.disabled = actionBusy !== null;
    downloadRawButton.addEventListener('click', () => {
      runFileDownload('raw', entry.path);
    });

    const downloadUnpackedButton = el(
      'button',
      'ogt2-button ogt2-button-subtle',
      actionBusy === 'decompressed' ? 'Decompressing…' : 'Download Unpacked',
    );
    downloadUnpackedButton.type = 'button';
    downloadUnpackedButton.dataset['testid'] = 'action-download-decompressed';
    downloadUnpackedButton.disabled = gzipState !== 'gzip' || actionBusy !== null;
    if (gzipState === 'plain') {
      downloadUnpackedButton.title = 'File does not have a gzip signature (1F 8B).';
    } else if (gzipState === 'error') {
      downloadUnpackedButton.title = 'Failed to verify gzip signature.';
    } else if (gzipState !== 'gzip') {
      downloadUnpackedButton.title = 'Checking gzip signature…';
    } else {
      downloadUnpackedButton.title = 'Decompress gzip stream in Worker and download locally';
    }
    downloadUnpackedButton.addEventListener('click', () => {
      runFileDownload('decompressed', entry.path);
    });

    actions.append(hexButton, downloadRawButton, downloadUnpackedButton);
    details.append(title, meta, actions);

    if (actionFeedback !== null) {
      const status = el(
        'p',
        `ogt2-action-status ${actionFeedback.kind === 'error' ? 'is-error' : 'is-ok'}`,
        actionFeedback.message,
      );
      status.dataset['testid'] = 'action-status';
      status.dataset['status'] = actionFeedback.kind;
      if (actionFeedback.kind === 'error') {
        status.setAttribute('role', 'alert');
      }
      details.append(status);
    }
  }

  function recomputeRows(resetScroll: boolean): void {
    rows = queryExplorer(index, scope, query);
    if (resetScroll) {
      list.scrollTop = 0;
    }
    renderToolbar();
    renderRows();
    thumbnailGallery?.setEntries(rows, resetScroll);
  }

  function navigate(target: ExplorerScope): void {
    scope = target;
    if (query.length > 0) {
      query = '';
      searchInput.value = '';
    }
    recomputeRows(true);
  }

  const selectFile = (path: string): void => {
    if (path === selectedPath) {
      return;
    }
    cancelActiveAction();
    actionFeedback = null;
    selectedPath = path;
    thumbnailGallery?.setSelectedPath(path);
    for (const row of rowsLayer.querySelectorAll<HTMLElement>('.ogt2-vlist-row')) {
      const isSelected = row.dataset['path'] === path;
      row.classList.toggle('is-selected', isSelected);
      row.setAttribute('aria-selected', String(isSelected));
    }
    const item = entryByPath.get(path);
    const currentSnapshot: VolEntry | null =
      item !== undefined && item.entry.kind === 'file'
        ? { ...item.entry, isGzip: statCache.getGzipState(path) === 'gzip' }
        : null;
    scannerPanel?.setEntry(currentSnapshot);
    analyzerPanel.setEntry(currentSnapshot);
    structViewPanel.setEntry(currentSnapshot);
    blindImagePanel.setEntry(currentSnapshot);
    evidencePackPanel.setEntry(currentSnapshot);
    if (imageViewerPanel !== null) {
      if (currentSnapshot !== null && shouldAutoPreviewEntry(currentSnapshot)) {
        imageViewerPanel.setEntry(currentSnapshot, false);
      } else {
        imageViewerPanel.setEntry(null);
      }
    }
    renderDetails();
    void statCache.ensure(path).then(
      () => {
        if (selectedPath === path) {
          const refreshed = entryByPath.get(path);
          if (refreshed !== undefined && refreshed.entry.kind === 'file') {
            const refreshedSnapshot: VolEntry = {
              ...refreshed.entry,
              isGzip: statCache.getGzipState(path) === 'gzip',
            };
            scannerPanel?.setEntry(refreshedSnapshot);
            analyzerPanel.setEntry(refreshedSnapshot);
            structViewPanel.setEntry(refreshedSnapshot);
            blindImagePanel.setEntry(refreshedSnapshot);
            evidencePackPanel.setEntry(refreshedSnapshot);
            if (
              imageViewerPanel !== null &&
              shouldAutoPreviewEntry(refreshedSnapshot) &&
              !imageViewerPanel.isOpenFor(path)
            ) {
              imageViewerPanel.setEntry(refreshedSnapshot, false);
            }
          }
          renderDetails();
        }
      },
      () => {
        if (selectedPath === path) {
          renderDetails();
        }
      },
    );

    if (
      item !== undefined &&
      item.entry.kind === 'file' &&
      item.entry.size > 0 &&
      !headProbeCache.has(path)
    ) {
      const probeLen = Math.min(item.entry.size, REGISTRY_HEAD_PROBE_BYTES);
      void source
        .readRange(path, 0, probeLen)
        .then((res) => {
          headProbeCache.set(path, res.bytes);
          if (!disposed && selectedPath === path) {
            renderDetails();
          }
        })
        .catch(() => {
          // Non-fatal probe failure; fallback classification still available by path if needed.
        });
    }
  };

  // ----- Image viewer, hex viewer, scanner & hash routing -------------------------------------
  const imageViewerPanel =
    source.imageDecoder !== undefined
      ? mountImageViewerPanel({
          container: workbench,
          decoder: source.imageDecoder,
          allEntries: entries,
          onStateChange(): void {
            if (!disposed) {
              renderDetails();
            }
          },
        })
      : null;

  const thumbnailGallery: ThumbnailGalleryHandle | null =
    source.imageDecoder !== undefined
      ? mountThumbnailGalleryPanel({
          container: galleryMount,
          decoder: source.imageDecoder,
          allEntries: entries,
          onSelectFile(path: string): void {
            selectFile(path);
            const item = entryByPath.get(path);
            if (item !== undefined && item.entry.kind === 'file' && imageViewerPanel !== null) {
              imageViewerPanel.openEntry({
                ...item.entry,
                isGzip: statCache.getGzipState(path) === 'gzip',
              });
              renderDetails();
            }
          },
        })
      : null;

  const setViewMode = (nextMode: 'list' | 'gallery'): void => {
    if (thumbnailGallery === null || viewMode === nextMode) {
      return;
    }
    viewMode = nextMode;
    const isGallery = nextMode === 'gallery';
    listScroll.hidden = isGallery;
    galleryMount.hidden = !isGallery;
    thumbnailGallery.setVisible(isGallery);
    if (viewListButton !== null && viewGalleryButton !== null) {
      viewListButton.classList.toggle('is-active', !isGallery);
      viewListButton.setAttribute('aria-pressed', String(!isGallery));
      viewGalleryButton.classList.toggle('is-active', isGallery);
      viewGalleryButton.setAttribute('aria-pressed', String(isGallery));
    }
  };

  viewListButton?.addEventListener('click', () => {
    setViewMode('list');
  });
  viewGalleryButton?.addEventListener('click', () => {
    setViewMode('gallery');
  });
  thumbnailGallery?.setEntries(rows, true);

  const hexPanel = mountHexViewPanel({
    container: workbench,
    source,
    onNavigateHash(hash: string): void {
      if (window.location.hash !== hash) {
        window.location.hash = hash;
      }
    },
    onClose(): void {
      if (parseHexHash(window.location.hash) !== null) {
        window.location.hash = '';
      }
      renderDetails();
    },
    onAddEvidence(draft): void {
      evidencePackPanel.addEntryQuick(draft);
    },
  });

  const scannerPanel =
    source.scanEntry !== undefined
      ? mountScannerPanel({
          container: workbench,
          scanEntry: source.scanEntry,
          onJumpToHit(hash: string): void {
            if (window.location.hash !== hash) {
              window.location.hash = hash;
            }
            const parsed = parseHexHash(hash);
            if (parsed !== null) {
              hexPanel.open(parsed);
              renderDetails();
            }
          },
          onAddEvidence(draft): void {
            evidencePackPanel.addEntryQuick(draft);
          },
        })
      : null;

  const analyzerPanel = mountAnalyzerPanel({
    container: workbench,
    source,
  });

  const structViewPanel = mountStructViewPanel({
    container: workbench,
    source,
  });

  const blindImagePanel = mountBlindImagePanel({
    container: workbench,
    source,
  });

  const evidencePackPanel = mountEvidencePackPanel({
    container: workbench,
    archiveFingerprint: info.fingerprint,
  });

  const applyHashRoute = (): void => {
    const parsed = parseHexHash(window.location.hash);
    if (parsed === null) {
      if (hexPanel.isOpen()) {
        hexPanel.close();
        renderDetails();
      }
      return;
    }
    const targetItem = entryByPath.get(parsed.path);
    if (targetItem === undefined || targetItem.entry.kind !== 'file') {
      return;
    }
    switchArchiveTab?.('explorer');
    if (selectedPath !== parsed.path) {
      selectFile(parsed.path);
    }
    hexPanel.open(parsed);
    renderDetails();
  };

  // ----- Events --------------------------------------------------------------------------------
  const onScroll = (): void => {
    scheduleRender();
  };
  const onRowsClick = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('.ogt2-vlist-row') : null;
    if (target === null) {
      return;
    }
    const path = target.dataset['path'];
    if (path === undefined) {
      return;
    }
    if (target.dataset['kind'] === 'dir') {
      navigate({ kind: 'dir', path });
    } else {
      selectFile(path);
    }
  };
  const onSearchInput = (): void => {
    query = searchInput.value;
    recomputeRows(true);
  };

  list.addEventListener('scroll', onScroll, { passive: true });
  rowsLayer.addEventListener('click', onRowsClick);
  searchInput.addEventListener('input', onSearchInput);
  window.addEventListener('hashchange', applyHashRoute);

  renderToolbar();
  renderRows();
  renderDetails();
  applyHashRoute();

  return {
    dispose(): void {
      disposed = true;
      cancelActiveAction();
      if (renderFrame !== null) {
        cancelAnimationFrame(renderFrame);
        renderFrame = null;
      }
      if (statTimer !== null) {
        clearTimeout(statTimer);
        statTimer = null;
      }
      statCache.dispose();
      carCatalogPanel?.dispose();
      thumbnailGallery?.dispose();
      imageViewerPanel?.dispose();
      hexPanel.dispose();
      scannerPanel?.dispose();
      analyzerPanel.dispose();
      structViewPanel.dispose();
      blindImagePanel.dispose();
      evidencePackPanel.dispose();
      list.removeEventListener('scroll', onScroll);
      rowsLayer.removeEventListener('click', onRowsClick);
      searchInput.removeEventListener('input', onSearchInput);
      window.removeEventListener('hashchange', applyHashRoute);
    },
  };
}

/**
 * Mounts the archive panel (M2.8): loading / error / explorer states for the opened GT2.VOL.
 */
export function mountArchivePanel(options: ArchivePanelOptions): ArchivePanelHandle {
  const panel = el('section', 'ogt2-archive');
  panel.dataset['testid'] = 'archive-panel';
  panel.setAttribute('aria-label', 'GT2.VOL Archive Explorer');
  panel.hidden = true;
  panel.dataset['volState'] = 'empty';
  options.container.append(panel);

  let controller: ExplorerController | null = null;

  const reset = (state: ArchivePanelState): void => {
    controller?.dispose();
    controller = null;
    panel.replaceChildren();
    panel.dataset['volState'] = state;
    panel.hidden = state === 'empty';
    options.onVisibilityChange?.(state !== 'empty', state);
  };

  return {
    showLoading(fileName: string): void {
      reset('loading');
      const text = el('p', 'ogt2-status-text', `Opening archive ${fileName} in Worker…`);
      text.dataset['testid'] = 'archive-loading';
      panel.append(el('h2', 'ogt2-status-title', 'VOL Explorer'), text);
    },
    showError(error: string | VolOpenErrorDiagnosis): void {
      reset('error');
      const diagnosis: VolOpenErrorDiagnosis =
        typeof error === 'string'
          ? {
              category: 'Unknown',
              title: 'Unable to Open Archive',
              summary: error,
              detail: null,
              guidance: 'Verify that you selected an unmodified GT2.VOL archive and try again.',
            }
          : error;

      const alertBox = el('div', 'ogt2-error-box');
      alertBox.setAttribute('role', 'alert');
      alertBox.setAttribute('aria-live', 'assertive');
      alertBox.tabIndex = -1;
      alertBox.dataset['errorCategory'] = diagnosis.category;

      const heading = el('h2', 'ogt2-status-title ogt2-status-error', diagnosis.title);
      const summaryText = el('p', 'ogt2-error-message', diagnosis.summary);
      summaryText.dataset['testid'] = 'archive-error';

      const guidanceText = el('p', 'ogt2-error-guidance', diagnosis.guidance);
      guidanceText.dataset['testid'] = 'archive-error-guidance';

      alertBox.append(heading, summaryText, guidanceText);

      if (
        diagnosis.detail !== null &&
        diagnosis.detail.length > 0 &&
        !diagnosis.summary.includes(diagnosis.detail)
      ) {
        const detailText = el('p', 'ogt2-error-detail', `Details: ${diagnosis.detail}`);
        detailText.dataset['testid'] = 'archive-error-detail';
        alertBox.append(detailText);
      }

      const actions = el('div', 'ogt2-actions');
      if (options.onChooseAnotherFile !== undefined) {
        const retryBtn = el('button', 'ogt2-button ogt2-button-primary', 'Choose Another File');
        retryBtn.type = 'button';
        retryBtn.dataset['testid'] = 'archive-error-retry';
        retryBtn.addEventListener('click', () => {
          options.onChooseAnotherFile?.();
        });
        actions.append(retryBtn);
      }
      if (options.onOpenLegalHelp !== undefined) {
        const helpBtn = el('button', 'ogt2-button ogt2-button-subtle', 'How to obtain GT2.VOL legally');
        helpBtn.type = 'button';
        helpBtn.dataset['testid'] = 'archive-error-help';
        helpBtn.addEventListener('click', () => {
          options.onOpenLegalHelp?.();
        });
        actions.append(helpBtn);
      }
      if (actions.childElementCount > 0) {
        alertBox.append(actions);
      }

      panel.append(alertBox);
      if (alertBox.isConnected) {
        alertBox.focus({ preventScroll: true });
      }
    },
    showArchive(info: VolInfo, entries: readonly VolEntry[], source: ArchiveExplorerSource): void {
      reset('ready');
      panel.append(el('h2', 'ogt2-status-title', 'VOL Explorer'));
      controller = mountExplorer(panel, info, entries, source);
    },
    clear(): void {
      reset('empty');
    },
    dispose(): void {
      controller?.dispose();
      controller = null;
      panel.remove();
    },
  };
}
