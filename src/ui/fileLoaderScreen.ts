import type { AppState, AppStateMachine, SelectedFileMeta } from '../app/appState';
import { type BrowserCapabilities, getWebGL2Diagnostics } from '../app/capabilities';
import { formatShortFingerprint } from '../io/fingerprint';
import { formatSizeMB } from './formatSize';

export interface FileMetaReadable {
  readonly name: string;
  readonly size: number;
}

/**
 * Extracts only metadata from a user-selected File without ever reading its
 * contents into RAM (hard rule: never call arrayBuffer/text/stream on GT2.VOL).
 */
export function extractFileMeta(file: FileMetaReadable): SelectedFileMeta {
  return {
    name: file.name,
    size: file.size,
  };
}

export interface RememberedFileInfo {
  readonly name: string;
  readonly note?: string;
}

export type AppViewMode = 'loader' | 'viewer' | 'tracks' | 'drive' | 'inspector';

export interface AppViewNavState {
  readonly hasViewer?: boolean;
  readonly hasTracks?: boolean;
  readonly hasDrive?: boolean;
}

export interface FileLoaderScreenHandle {
  /** Container (inside the card, below the status panel) hosting the GT2.VOL explorer (M2.8). */
  readonly archiveContainer: HTMLElement;
  /** Widens the card for the explorer layout. */
  setWide(wide: boolean): void;
  setAppViewMode(mode: AppViewMode, options?: AppViewNavState): void;
  setRememberedFile(info: RememberedFileInfo | null): void;
  setClearDataStatus(message: string | null): void;
  dispose(): void;
}

export interface FileLoaderScreenOptions {
  readonly container: HTMLElement;
  readonly stateMachine: AppStateMachine;
  readonly capabilities: BrowserCapabilities;
  readonly onFileSelected: (file: File) => void;
  readonly onReset: () => void;
  readonly onSwitchToViewer?: () => void;
  readonly onSwitchToTracks?: () => void;
  readonly onSwitchToDrive?: () => void;
  /**
   * Optional File System Access API picker callback.
   * Returns `true` if handled (file picked or user cancelled), or `false` to fall back to `<input type="file">`.
   */
  readonly onPickFileWithHandle?: () => Promise<boolean>;
  /**
   * Optional callback invoked when the user clicks to reopen a previously remembered FileSystemFileHandle.
   */
  readonly onReopenRememberedFile?: () => Promise<void>;
  /**
   * Optional callback invoked when the user clicks "Clear Data" to purge local cache, settings,
   * race history, ghosts, and saved file handle.
   */
  readonly onClearData?: () => Promise<void>;
  /**
   * Optional callback invoked when the user clicks "Reset Settings" to restore default
   * preferences without wiping race history or ghosts (`M12.3`).
   */
  readonly onResetSettings?: () => void;
  /**
   * Optional callback invoked when the user clicks "Key Bindings" (`M12.9`).
   */
  readonly onOpenKeyBindings?: () => void;
  /**
   * Optional callback invoked when the user opens the "How to obtain GT2.VOL legally" help dialog (`M12.5`).
   */
  readonly onOpenLegalHelp?: () => void;
}

interface CapabilityRow {
  readonly key: string;
  readonly label: string;
  readonly supported: boolean;
  readonly required: boolean;
}

function createCapabilitiesSection(capabilities: BrowserCapabilities): HTMLElement {
  const section = document.createElement('section');
  section.className = 'ogt2-capabilities';
  section.dataset['testid'] = 'capabilities-panel';

  const heading = document.createElement('h2');
  heading.className = 'ogt2-cap-title';
  heading.textContent = 'Browser Capabilities';

  const list = document.createElement('ul');
  list.className = 'ogt2-cap-list';

  const rows: readonly CapabilityRow[] = [
    { key: 'webgl2', label: 'WebGL2', supported: capabilities.webgl2, required: true },
    {
      key: 'gzip',
      label: "DecompressionStream('gzip')",
      supported: capabilities.gzipDecompressionStream,
      required: false,
    },
    {
      key: 'module-worker',
      label: 'Worker (module)',
      supported: capabilities.moduleWorker,
      required: false,
    },
    {
      key: 'file-picker',
      label: 'showOpenFilePicker',
      supported: capabilities.showOpenFilePicker,
      required: false,
    },
  ];

  for (const row of rows) {
    const item = document.createElement('li');
    item.className = 'ogt2-cap-item';
    item.dataset['capability'] = row.key;
    item.dataset['supported'] = String(row.supported);

    const name = document.createElement('span');
    name.className = 'ogt2-cap-name';
    name.textContent = row.label;

    const status = document.createElement('span');
    if (row.supported) {
      status.className = 'ogt2-cap-badge is-ok';
      status.textContent = 'Available';
    } else if (row.required) {
      status.className = 'ogt2-cap-badge is-error';
      status.textContent = 'Missing (required)';
    } else {
      status.className = 'ogt2-cap-badge is-warn';
      status.textContent = 'Missing (fallback)';
    }

    item.append(name, status);
    list.append(item);
  }

  section.append(heading, list);
  return section;
}

export function mountFileLoaderScreen(options: FileLoaderScreenOptions): FileLoaderScreenHandle {
  const {
    container,
    stateMachine,
    capabilities,
    onFileSelected,
    onReset,
    onPickFileWithHandle,
    onReopenRememberedFile,
  } = options;

  const overlay = document.createElement('main');
  overlay.className = 'ogt2-overlay';

  const card = document.createElement('section');
  card.className = 'ogt2-card';
  card.setAttribute('aria-labelledby', 'ogt2-title');

  const header = document.createElement('header');
  header.className = 'ogt2-header';

  const badge = document.createElement('span');
  badge.className = 'ogt2-badge';
  badge.textContent = 'OpenGT2 Web Engine';

  const title = document.createElement('h1');
  title.id = 'ogt2-title';
  title.className = 'ogt2-title';
  title.textContent = 'Load Your GT2.VOL';

  const subtitle = document.createElement('p');
  subtitle.className = 'ogt2-subtitle';
  subtitle.textContent =
    'Pure browser engine running locally from your user-supplied game archive.';

  header.append(badge, title, subtitle);

  const dropzone = document.createElement('div');
  dropzone.className = 'ogt2-dropzone';
  dropzone.dataset['testid'] = 'dropzone';
  dropzone.setAttribute('role', 'region');
  dropzone.setAttribute('aria-label', 'GT2.VOL file drop zone');

  const dropPrompt = document.createElement('p');
  dropPrompt.className = 'ogt2-drop-prompt';
  dropPrompt.textContent = 'Drag and drop your GT2.VOL file here';

  const dropHint = document.createElement('p');
  dropHint.className = 'ogt2-drop-hint';
  dropHint.textContent = 'or choose a local file — archive contents are streamed on demand, never loaded wholly into RAM.';

  const fileInput = document.createElement('input');
  fileInput.id = 'ogt2-vol-file-input';
  fileInput.name = 'volFile';
  fileInput.type = 'file';
  fileInput.className = 'ogt2-file-input';
  fileInput.dataset['testid'] = 'file-input';
  fileInput.accept = '.vol,.VOL';
  fileInput.setAttribute('aria-label', 'Select local GT2.VOL file');

  const selectButton = document.createElement('button');
  selectButton.type = 'button';
  selectButton.className = 'ogt2-button ogt2-button-primary';
  selectButton.dataset['testid'] = 'select-file-button';
  selectButton.textContent = 'Select GT2.VOL File';

  const legalHelpButton = document.createElement('button');
  legalHelpButton.type = 'button';
  legalHelpButton.className = 'ogt2-button ogt2-button-subtle';
  legalHelpButton.dataset['testid'] = 'open-legal-help-button';
  legalHelpButton.textContent = 'How to obtain GT2.VOL legally';
  legalHelpButton.hidden = options.onOpenLegalHelp === undefined;

  const dropzoneActions = document.createElement('div');
  dropzoneActions.className = 'ogt2-dropzone-actions';
  dropzoneActions.append(selectButton, legalHelpButton);

  const rememberedPanel = document.createElement('div');
  rememberedPanel.className = 'ogt2-remembered';
  rememberedPanel.dataset['testid'] = 'remembered-file-panel';
  rememberedPanel.hidden = true;

  const rememberedLabel = document.createElement('p');
  rememberedLabel.className = 'ogt2-remembered-label';

  const reopenButton = document.createElement('button');
  reopenButton.type = 'button';
  reopenButton.className = 'ogt2-button';
  reopenButton.dataset['testid'] = 'reopen-file-button';
  reopenButton.textContent = 'Reopen';

  const rememberedNote = document.createElement('p');
  rememberedNote.className = 'ogt2-remembered-note';
  rememberedNote.dataset['testid'] = 'remembered-file-note';
  rememberedNote.hidden = true;

  rememberedPanel.append(rememberedLabel, reopenButton, rememberedNote);

  dropzone.append(dropPrompt, dropHint, dropzoneActions, fileInput, rememberedPanel);

  const statusPanel = document.createElement('section');
  statusPanel.className = 'ogt2-status';
  statusPanel.dataset['testid'] = 'status-panel';
  statusPanel.setAttribute('aria-live', 'polite');

  const legalFooter = document.createElement('footer');
  legalFooter.className = 'ogt2-legal';
  legalFooter.dataset['testid'] = 'legal-notice';

  const privacyNote = document.createElement('p');
  privacyNote.className = 'ogt2-legal-strong';
  privacyNote.textContent = 'Your file never leaves your computer.';

  const disclaimer = document.createElement('p');
  disclaimer.className = 'ogt2-legal-text';
  disclaimer.textContent =
    'OpenGT2 is an independent open-source project not affiliated with Sony Interactive Entertainment or Polyphony Digital. Requires your own legal copy of GT2.VOL.';

  legalFooter.append(privacyNote, disclaimer);

  const capabilitiesSection = createCapabilitiesSection(capabilities);

  const storageSection = document.createElement('section');
  storageSection.className = 'ogt2-storage';
  storageSection.dataset['testid'] = 'local-storage-panel';

  const storageRow = document.createElement('div');
  storageRow.className = 'ogt2-storage-row';

  const storageHint = document.createElement('p');
  storageHint.className = 'ogt2-storage-hint';
  storageHint.textContent = 'Local cache and remembered file handle (IndexedDB).';

  const storageActions = document.createElement('div');
  storageActions.className = 'ogt2-storage-actions';

  const keyBindingsButton = document.createElement('button');
  keyBindingsButton.type = 'button';
  keyBindingsButton.className = 'ogt2-button ogt2-button-subtle';
  keyBindingsButton.dataset['testid'] = 'open-keybindings-button';
  keyBindingsButton.textContent = 'Key Bindings';
  keyBindingsButton.hidden = options.onOpenKeyBindings === undefined;

  const resetSettingsButton = document.createElement('button');
  resetSettingsButton.type = 'button';
  resetSettingsButton.className = 'ogt2-button ogt2-button-subtle';
  resetSettingsButton.dataset['testid'] = 'reset-settings-button';
  resetSettingsButton.textContent = 'Reset Settings';

  const clearDataButton = document.createElement('button');
  clearDataButton.type = 'button';
  clearDataButton.className = 'ogt2-button ogt2-button-subtle';
  clearDataButton.dataset['testid'] = 'clear-data-button';
  clearDataButton.textContent = 'Clear Data';

  const clearDataStatus = document.createElement('p');
  clearDataStatus.className = 'ogt2-storage-status';
  clearDataStatus.dataset['testid'] = 'clear-data-status';
  clearDataStatus.setAttribute('aria-live', 'polite');
  clearDataStatus.hidden = true;

  storageActions.append(keyBindingsButton, resetSettingsButton, clearDataButton);
  storageRow.append(storageHint, storageActions);
  storageSection.append(storageRow, clearDataStatus);

  const archiveContainer = document.createElement('div');
  archiveContainer.className = 'ogt2-archive-slot';
  archiveContainer.dataset['testid'] = 'archive-slot';

  const inspectorNav = document.createElement('nav');
  inspectorNav.className = 'ogt2-inspector-nav';
  inspectorNav.dataset['testid'] = 'inspector-nav';
  inspectorNav.setAttribute('aria-label', 'View switcher');
  inspectorNav.hidden = true;

  const inspectorViewerBtn = document.createElement('button');
  inspectorViewerBtn.type = 'button';
  inspectorViewerBtn.className = 'ogt2-button ogt2-button-subtle';
  inspectorViewerBtn.dataset['testid'] = 'inspector-nav-viewer';
  inspectorViewerBtn.textContent = '← Cars 3D';

  const inspectorTracksBtn = document.createElement('button');
  inspectorTracksBtn.type = 'button';
  inspectorTracksBtn.className = 'ogt2-button ogt2-button-subtle';
  inspectorTracksBtn.dataset['testid'] = 'inspector-nav-tracks';
  inspectorTracksBtn.textContent = 'Tracks';
  inspectorTracksBtn.hidden = true;

  const inspectorDriveBtn = document.createElement('button');
  inspectorDriveBtn.type = 'button';
  inspectorDriveBtn.className = 'ogt2-button ogt2-button-subtle';
  inspectorDriveBtn.dataset['testid'] = 'inspector-nav-drive';
  inspectorDriveBtn.textContent = 'Drive';
  inspectorDriveBtn.hidden = true;

  const inspectorSelfBtn = document.createElement('button');
  inspectorSelfBtn.type = 'button';
  inspectorSelfBtn.className = 'ogt2-button ogt2-button-subtle is-active';
  inspectorSelfBtn.dataset['testid'] = 'inspector-nav-inspector';
  inspectorSelfBtn.setAttribute('aria-pressed', 'true');
  inspectorSelfBtn.textContent = 'Archive Inspector';

  inspectorNav.append(inspectorViewerBtn, inspectorTracksBtn, inspectorDriveBtn, inspectorSelfBtn);

  card.append(
    header,
    inspectorNav,
    dropzone,
    statusPanel,
    archiveContainer,
    capabilitiesSection,
    storageSection,
    legalFooter,
  );
  overlay.append(card);
  container.append(overlay);

  const handleSelectedFile = (file: File | undefined): void => {
    if (file === undefined) {
      return;
    }
    onFileSelected(file);
  };

  const triggerInputFallback = (): void => {
    fileInput.value = '';
    fileInput.click();
  };

  const onSelectButtonClick = (): void => {
    if (capabilities.showOpenFilePicker && onPickFileWithHandle !== undefined) {
      void onPickFileWithHandle()
        .then((handled) => {
          if (!handled) {
            triggerInputFallback();
          }
        })
        .catch(() => {
          triggerInputFallback();
        });
      return;
    }
    triggerInputFallback();
  };

  const onReopenButtonClick = (): void => {
    if (onReopenRememberedFile === undefined) {
      return;
    }
    reopenButton.disabled = true;
    void onReopenRememberedFile()
      .catch(() => {
        // Handled gracefully by caller / UI status without uncaught rejections.
      })
      .finally(() => {
        reopenButton.disabled = false;
      });
  };

  const setClearDataStatus = (message: string | null): void => {
    if (message === null || message.length === 0) {
      clearDataStatus.hidden = true;
      clearDataStatus.textContent = '';
      return;
    }
    clearDataStatus.hidden = false;
    clearDataStatus.textContent = message;
  };

  const onOpenKeyBindingsClick = (): void => {
    options.onOpenKeyBindings?.();
  };

  const onOpenLegalHelpClick = (): void => {
    options.onOpenLegalHelp?.();
  };

  const onResetSettingsButtonClick = (): void => {
    options.onResetSettings?.();
    setClearDataStatus('Preferences reset to defaults (race history and ghosts preserved).');
  };

  const onClearDataButtonClick = (): void => {
    if (options.onClearData === undefined) {
      setClearDataStatus('Local data cleared.');
      return;
    }
    clearDataButton.disabled = true;
    void options
      .onClearData()
      .then(() => {
        setClearDataStatus('Local cache and remembered file handle cleared.');
      })
      .catch(() => {
        setClearDataStatus('Failed to clear all local data.');
      })
      .finally(() => {
        clearDataButton.disabled = false;
      });
  };

  const onFileInputChange = (): void => {
    const file = fileInput.files?.[0];
    handleSelectedFile(file);
  };

  const onDragEnter = (event: DragEvent): void => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  };

  const onDragOver = (event: DragEvent): void => {
    event.preventDefault();
    if (event.dataTransfer !== null) {
      event.dataTransfer.dropEffect = 'copy';
    }
    dropzone.classList.add('is-dragover');
  };

  const onDragLeave = (event: DragEvent): void => {
    if (event.currentTarget === dropzone && !dropzone.contains(event.relatedTarget as Node | null)) {
      dropzone.classList.remove('is-dragover');
    }
  };

  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files[0];
    handleSelectedFile(file);
  };

  const onWindowDragOver = (event: DragEvent): void => {
    event.preventDefault();
  };

  const onWindowDrop = (event: DragEvent): void => {
    event.preventDefault();
  };

  const onInspectorViewerClick = (): void => {
    options.onSwitchToViewer?.();
  };

  const onInspectorTracksClick = (): void => {
    options.onSwitchToTracks?.();
  };

  const onInspectorDriveClick = (): void => {
    options.onSwitchToDrive?.();
  };

  inspectorViewerBtn.addEventListener('click', onInspectorViewerClick);
  inspectorTracksBtn.addEventListener('click', onInspectorTracksClick);
  inspectorDriveBtn.addEventListener('click', onInspectorDriveClick);
  selectButton.addEventListener('click', onSelectButtonClick);
  legalHelpButton.addEventListener('click', onOpenLegalHelpClick);
  reopenButton.addEventListener('click', onReopenButtonClick);
  keyBindingsButton.addEventListener('click', onOpenKeyBindingsClick);
  resetSettingsButton.addEventListener('click', onResetSettingsButtonClick);
  clearDataButton.addEventListener('click', onClearDataButtonClick);
  fileInput.addEventListener('change', onFileInputChange);
  dropzone.addEventListener('dragenter', onDragEnter);
  dropzone.addEventListener('dragover', onDragOver);
  dropzone.addEventListener('dragleave', onDragLeave);
  dropzone.addEventListener('drop', onDrop);
  window.addEventListener('dragover', onWindowDragOver);
  window.addEventListener('drop', onWindowDrop);

  const renderState = (state: AppState): void => {
    container.dataset['state'] = state.kind;
    statusPanel.replaceChildren();

    switch (state.kind) {
      case 'NoFile': {
        dropzone.hidden = false;
        statusPanel.hidden = true;
        statusPanel.removeAttribute('role');
        statusPanel.setAttribute('aria-live', 'polite');
        break;
      }

      case 'Loading': {
        dropzone.hidden = true;
        statusPanel.hidden = false;
        statusPanel.setAttribute('role', 'status');
        statusPanel.setAttribute('aria-live', 'polite');

        const heading = document.createElement('h2');
        heading.className = 'ogt2-status-title';
        heading.textContent = 'Reading file metadata…';

        const details = document.createElement('p');
        details.className = 'ogt2-status-text';
        details.textContent = `${state.file.name} (${formatSizeMB(state.file.size)})`;

        statusPanel.append(heading, details);
        break;
      }

      case 'Ready': {
        dropzone.hidden = true;
        statusPanel.hidden = false;
        statusPanel.setAttribute('role', 'status');
        statusPanel.setAttribute('aria-live', 'polite');

        const heading = document.createElement('h2');
        heading.className = 'ogt2-status-title';
        heading.textContent = 'Archive Selected';

        const metaList = document.createElement('dl');
        metaList.className = 'ogt2-meta-list';

        const nameTerm = document.createElement('dt');
        nameTerm.textContent = 'File Name';
        const nameValue = document.createElement('dd');
        nameValue.dataset['testid'] = 'file-name';
        nameValue.textContent = state.file.name;

        const sizeTerm = document.createElement('dt');
        sizeTerm.textContent = 'Size';
        const sizeValue = document.createElement('dd');
        sizeValue.dataset['testid'] = 'file-size';
        sizeValue.textContent = formatSizeMB(state.file.size);

        metaList.append(nameTerm, nameValue, sizeTerm, sizeValue);

        if (state.file.fingerprint !== undefined) {
          const fpTerm = document.createElement('dt');
          fpTerm.textContent = 'Fingerprint';
          const fpValue = document.createElement('dd');
          fpValue.dataset['testid'] = 'file-fingerprint';
          fpValue.dataset['fullFingerprint'] = state.file.fingerprint;
          fpValue.title = state.file.fingerprint;
          fpValue.textContent = formatShortFingerprint(state.file.fingerprint);
          metaList.append(fpTerm, fpValue);
        }

        const actions = document.createElement('div');
        actions.className = 'ogt2-actions';

        const changeButton = document.createElement('button');
        changeButton.type = 'button';
        changeButton.className = 'ogt2-button';
        changeButton.dataset['testid'] = 'reset-file-button';
        changeButton.textContent = 'Change File';
        changeButton.addEventListener('click', onReset);

        actions.append(changeButton);
        statusPanel.append(heading, metaList, actions);
        break;
      }

      case 'Error': {
        dropzone.hidden = true;
        statusPanel.hidden = false;
        statusPanel.setAttribute('role', 'alert');
        statusPanel.setAttribute('aria-live', 'assertive');

        const isWebGl2Missing = !capabilities.webgl2;
        const alertBox = document.createElement('div');
        alertBox.className = 'ogt2-error-box';
        alertBox.tabIndex = -1;

        const heading = document.createElement('h2');
        heading.className = 'ogt2-status-title ogt2-status-error';

        const message = document.createElement('p');
        message.className = 'ogt2-error-message';
        message.dataset['testid'] = 'error-message';

        if (isWebGl2Missing) {
          const diag = getWebGL2Diagnostics();
          heading.textContent = diag.title;
          message.textContent = state.message;

          const degradeNote = document.createElement('p');
          degradeNote.className = 'ogt2-error-guidance';
          degradeNote.dataset['testid'] = 'webgl2-degradation-note';
          degradeNote.textContent = diag.degradationNote;

          const stepsHeading = document.createElement('h3');
          stepsHeading.className = 'ogt2-error-subheading';
          stepsHeading.textContent = 'Browser Troubleshooting Steps';

          const stepsList = document.createElement('ul');
          stepsList.className = 'ogt2-troubleshoot-list';
          stepsList.dataset['testid'] = 'webgl2-troubleshooting-steps';
          for (const step of diag.troubleshootingSteps) {
            const li = document.createElement('li');
            li.textContent = step;
            stepsList.append(li);
          }

          alertBox.append(heading, message, degradeNote, stepsHeading, stepsList);
        } else {
          heading.textContent = 'Unable to Load Archive';
          message.textContent = state.message;
          alertBox.append(heading, message);
        }

        if (state.file !== undefined) {
          const fileInfo = document.createElement('p');
          fileInfo.className = 'ogt2-status-text';
          fileInfo.textContent = `${state.file.name} (${formatSizeMB(state.file.size)})`;
          alertBox.append(fileInfo);
        }

        const actions = document.createElement('div');
        actions.className = 'ogt2-actions';

        if (capabilities.webgl2) {
          const retryButton = document.createElement('button');
          retryButton.type = 'button';
          retryButton.className = 'ogt2-button ogt2-button-primary';
          retryButton.dataset['testid'] = 'reset-file-button';
          retryButton.textContent = 'Choose Another File';
          retryButton.addEventListener('click', onReset);
          actions.append(retryButton);
        }

        if (options.onOpenLegalHelp !== undefined) {
          const helpButton = document.createElement('button');
          helpButton.type = 'button';
          helpButton.className = 'ogt2-button ogt2-button-subtle';
          helpButton.dataset['testid'] = 'error-legal-help-button';
          helpButton.textContent = 'How to obtain GT2.VOL legally';
          helpButton.addEventListener('click', onOpenLegalHelpClick);
          actions.append(helpButton);
        }

        if (actions.childElementCount > 0) {
          alertBox.append(actions);
        }

        statusPanel.append(alertBox);
        if (alertBox.isConnected) {
          alertBox.focus({ preventScroll: true });
        }
        break;
      }
    }
  };

  const setRememberedFile = (info: RememberedFileInfo | null): void => {
    if (info === null) {
      rememberedPanel.hidden = true;
      rememberedLabel.textContent = '';
      rememberedNote.hidden = true;
      rememberedNote.textContent = '';
      return;
    }
    rememberedPanel.hidden = false;
    rememberedLabel.textContent = `Remembered file: ${info.name}`;
    reopenButton.textContent = `Reopen (${info.name})`;
    if (info.note !== undefined && info.note.length > 0) {
      rememberedNote.hidden = false;
      rememberedNote.textContent = info.note;
    } else {
      rememberedNote.hidden = true;
      rememberedNote.textContent = '';
    }
  };

  renderState(stateMachine.getState());
  const unsubscribe = stateMachine.subscribe(renderState);

  return {
    archiveContainer,
    setWide(wide: boolean): void {
      card.classList.toggle('is-wide', wide);
    },
    setAppViewMode(mode: AppViewMode, modeOptions?: AppViewNavState): void {
      container.dataset['viewMode'] = mode;
      overlay.hidden = mode === 'viewer' || mode === 'tracks' || mode === 'drive';
      const hasViewer = modeOptions?.hasViewer === true;
      const hasTracks = modeOptions?.hasTracks === true;
      const hasDrive = modeOptions?.hasDrive === true;
      inspectorViewerBtn.hidden = !hasViewer;
      inspectorTracksBtn.hidden = !hasTracks;
      inspectorDriveBtn.hidden = !hasDrive;
      inspectorNav.hidden = mode !== 'inspector' || (!hasViewer && !hasTracks && !hasDrive);
    },
    setRememberedFile,
    setClearDataStatus,
    dispose(): void {
      unsubscribe();
      inspectorViewerBtn.removeEventListener('click', onInspectorViewerClick);
      inspectorTracksBtn.removeEventListener('click', onInspectorTracksClick);
      inspectorDriveBtn.removeEventListener('click', onInspectorDriveClick);
      selectButton.removeEventListener('click', onSelectButtonClick);
      legalHelpButton.removeEventListener('click', onOpenLegalHelpClick);
      reopenButton.removeEventListener('click', onReopenButtonClick);
      keyBindingsButton.removeEventListener('click', onOpenKeyBindingsClick);
      resetSettingsButton.removeEventListener('click', onResetSettingsButtonClick);
      clearDataButton.removeEventListener('click', onClearDataButtonClick);
      fileInput.removeEventListener('change', onFileInputChange);
      dropzone.removeEventListener('dragenter', onDragEnter);
      dropzone.removeEventListener('dragover', onDragOver);
      dropzone.removeEventListener('dragleave', onDragLeave);
      dropzone.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('drop', onWindowDrop);
      overlay.remove();
    },
  };
}
