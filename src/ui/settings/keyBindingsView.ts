import {
  CONTEXT_ACTION_METADATA,
  CONTEXT_TABS,
  type InputAction,
  type InputBindings,
  type InputContext,
  type InputManager,
  type IntraContextConflict,
  cloneInputBindings,
  evaluateKeyCapture,
  formatKeyCodeLabel,
  getActionLabel,
  rebindActionKey,
  removeActionKeySlot,
  resetAllBindings,
  resetContextBindings,
} from '../../core/input';
import type { LocalStore } from '../../io';

export interface KeyBindingsModalOptions {
  readonly container: HTMLElement;
  readonly inputManager: InputManager;
  readonly localStore: LocalStore;
  readonly onOpenChange?: (open: boolean) => void;
}

export interface KeyBindingsModalHandle {
  open(initialContext?: InputContext): void;
  close(): void;
  isOpen(): boolean;
  syncBindings(bindings: InputBindings): void;
  dispose(): void;
}

interface ActiveCaptureState {
  readonly context: InputContext;
  readonly action: InputAction;
  readonly slotIndex: number;
}

interface PendingConflictState {
  readonly context: InputContext;
  readonly action: InputAction;
  readonly slotIndex: number;
  readonly code: string;
  readonly conflicts: readonly IntraContextConflict[];
  readonly message: string;
}

type FeedbackTone = 'info' | 'ok' | 'warn' | 'error';

interface FeedbackBannerState {
  readonly tone: FeedbackTone;
  readonly message: string;
}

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

/**
 * Keyboard-accessible Key Rebinding screen (`M12.9`):
 * - Switches between `race`, `menu`, `viewer`, and `freecam` contexts.
 * - Captures physical `KeyboardEvent.code` while preserving dual bindings (WASD + Arrows).
 * - Rejects forbidden Ctrl/Alt/Meta/OS keys and modifier-held combinations (§1.6) with clear inline notices.
 * - Detects and resolves intra-context conflicts while allowing cross-context key reuse.
 * - Resets individual contexts or all bindings and persists live via `LocalStore` + `InputManager`.
 */
export function mountKeyBindingsModal(options: KeyBindingsModalOptions): KeyBindingsModalHandle {
  const { container, inputManager, localStore, onOpenChange } = options;

  let open = false;
  let disposed = false;
  let activeContext: InputContext = 'race';
  let bindings: InputBindings = cloneInputBindings(inputManager.getBindings());
  let capture: ActiveCaptureState | null = null;
  let pendingConflict: PendingConflictState | null = null;
  let feedback: FeedbackBannerState | null = null;
  let previousFocusedElement: HTMLElement | null = null;

  const backdrop = el('div', 'ogt2-kb-backdrop');
  backdrop.dataset['testid'] = 'keybindings-modal';
  backdrop.hidden = true;

  const dialog = el('section', 'ogt2-kb-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ogt2-kb-title');
  dialog.tabIndex = -1;

  // Header
  const header = el('header', 'ogt2-kb-header');
  const headerText = el('div', 'ogt2-kb-header-text');
  const titleEl = el('h2', 'ogt2-kb-title', 'Key Bindings');
  titleEl.id = 'ogt2-kb-title';
  const subtitleEl = el(
    'p',
    'ogt2-kb-subtitle',
    'Physical KeyboardEvent.code bindings (simultaneous WASD + Arrows supported). Ctrl, Alt, and Meta/OS are forbidden.',
  );
  headerText.append(titleEl, subtitleEl);

  const closeTopBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-kb-close', 'Close');
  closeTopBtn.type = 'button';
  closeTopBtn.dataset['testid'] = 'keybindings-close-btn';
  header.append(headerText, closeTopBtn);

  // Context Tabs
  const tabBar = el('div', 'ogt2-kb-tabs');
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Input context');
  const tabButtons = new Map<InputContext, HTMLButtonElement>();

  for (const tabMeta of CONTEXT_TABS) {
    const btn = el('button', 'ogt2-button ogt2-button-subtle ogt2-kb-tab', tabMeta.label);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset['testid'] = `keybindings-tab-${tabMeta.context}`;
    btn.dataset['context'] = tabMeta.context;
    btn.addEventListener('click', () => {
      switchTab(tabMeta.context);
    });
    tabButtons.set(tabMeta.context, btn);
    tabBar.append(btn);
  }

  tabBar.addEventListener('keydown', (event: KeyboardEvent) => {
    if (capture !== null) {
      return;
    }
    const idx = CONTEXT_TABS.findIndex((t) => t.context === activeContext);
    if (idx < 0) {
      return;
    }
    if (event.code === 'ArrowRight') {
      event.preventDefault();
      const next = CONTEXT_TABS[(idx + 1) % CONTEXT_TABS.length];
      if (next !== undefined) {
        switchTab(next.context);
        tabButtons.get(next.context)?.focus();
      }
    } else if (event.code === 'ArrowLeft') {
      event.preventDefault();
      const prev = CONTEXT_TABS[(idx - 1 + CONTEXT_TABS.length) % CONTEXT_TABS.length];
      if (prev !== undefined) {
        switchTab(prev.context);
        tabButtons.get(prev.context)?.focus();
      }
    }
  });

  const contextDescEl = el('p', 'ogt2-kb-context-desc', '');

  // Inline feedback / capture / conflict bar
  const noticeBar = el('div', 'ogt2-kb-notice');
  noticeBar.dataset['testid'] = 'keybindings-notice';
  noticeBar.setAttribute('role', 'status');
  noticeBar.setAttribute('aria-live', 'polite');
  noticeBar.hidden = true;

  const noticeTextEl = el('span', 'ogt2-kb-notice-text', '');
  const noticeActionsEl = el('div', 'ogt2-kb-notice-actions');
  noticeBar.append(noticeTextEl, noticeActionsEl);

  // Action rows container
  const listWrap = el('div', 'ogt2-kb-list');
  listWrap.dataset['testid'] = 'keybindings-list';

  // Footer
  const footer = el('footer', 'ogt2-kb-footer');
  const resetContextBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Reset Context');
  resetContextBtn.type = 'button';
  resetContextBtn.dataset['testid'] = 'keybindings-reset-context';

  const resetAllBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Reset All Defaults');
  resetAllBtn.type = 'button';
  resetAllBtn.dataset['testid'] = 'keybindings-reset-all';

  const doneBtn = el('button', 'ogt2-button ogt2-button-primary', 'Done');
  doneBtn.type = 'button';
  doneBtn.dataset['testid'] = 'keybindings-done';

  footer.append(resetContextBtn, resetAllBtn, doneBtn);

  dialog.append(header, tabBar, contextDescEl, noticeBar, listWrap, footer);
  backdrop.append(dialog);
  container.append(backdrop);

  const commitBindings = (next: InputBindings, nextFeedback: FeedbackBannerState): void => {
    const saved = localStore.savePreferences({ keyBindings: next });
    bindings = cloneInputBindings(saved.keyBindings);
    inputManager.setBindings(bindings);
    inputManager.releaseAll();
    capture = null;
    pendingConflict = null;
    feedback = nextFeedback;
    render();
  };

  const switchTab = (nextContext: InputContext): void => {
    activeContext = nextContext;
    capture = null;
    pendingConflict = null;
    feedback = null;
    render();
  };

  const startCapture = (context: InputContext, action: InputAction, slotIndex: number): void => {
    capture = { context, action, slotIndex };
    pendingConflict = null;
    feedback = {
      tone: 'info',
      message: `Listening for "${getActionLabel(context, action)}" (slot ${String(slotIndex + 1)}) — press any non-modifier key…`,
    };
    render();
  };

  const renderNotice = (): void => {
    noticeActionsEl.replaceChildren();
    noticeBar.classList.remove('is-info', 'is-ok', 'is-warn', 'is-error');

    if (pendingConflict !== null) {
      const conflict = pendingConflict;
      noticeBar.hidden = false;
      noticeBar.classList.add('is-warn');
      noticeTextEl.textContent = conflict.message;

      const replaceBtn = el('button', 'ogt2-button ogt2-button-primary ogt2-kb-mini-btn', 'Replace');
      replaceBtn.type = 'button';
      replaceBtn.dataset['testid'] = 'keybindings-conflict-replace';
      replaceBtn.addEventListener('click', () => {
        const res = rebindActionKey(bindings, {
          context: conflict.context,
          action: conflict.action,
          slotIndex: conflict.slotIndex,
          code: conflict.code,
          conflictStrategy: 'replace',
        });
        if (res.ok) {
          commitBindings(res.bindings, {
            tone: 'ok',
            message: `Bound ${formatKeyCodeLabel(conflict.code)} (${conflict.code}) to ${getActionLabel(conflict.context, conflict.action)} (replaced previous assignment).`,
          });
        }
      });

      const cancelBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-kb-mini-btn', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.dataset['testid'] = 'keybindings-conflict-cancel';
      cancelBtn.addEventListener('click', () => {
        pendingConflict = null;
        feedback = null;
        render();
      });

      noticeActionsEl.append(replaceBtn, cancelBtn);
      return;
    }

    if (feedback === null) {
      noticeBar.hidden = true;
      noticeTextEl.textContent = '';
      return;
    }

    noticeBar.hidden = false;
    noticeBar.classList.add(`is-${feedback.tone}`);
    noticeTextEl.textContent = feedback.message;

    if (capture !== null) {
      const cancelCapBtn = el(
        'button',
        'ogt2-button ogt2-button-subtle ogt2-kb-mini-btn',
        'Cancel Capture',
      );
      cancelCapBtn.type = 'button';
      cancelCapBtn.dataset['testid'] = 'keybindings-capture-cancel';
      cancelCapBtn.addEventListener('click', () => {
        capture = null;
        feedback = null;
        render();
      });
      noticeActionsEl.append(cancelCapBtn);
    }
  };

  const render = (): void => {
    if (disposed) {
      return;
    }
    const activeTabMeta =
      CONTEXT_TABS.find((t) => t.context === activeContext) ?? CONTEXT_TABS[0];

    for (const [ctx, btn] of tabButtons.entries()) {
      const selected = ctx === activeContext;
      btn.classList.toggle('is-active', selected);
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }

    if (activeTabMeta !== undefined) {
      contextDescEl.textContent = activeTabMeta.description;
      resetContextBtn.textContent = `Reset ${activeTabMeta.label}`;
    }

    renderNotice();

    listWrap.replaceChildren();
    const actionsMeta = CONTEXT_ACTION_METADATA[activeContext];
    const contextMap = bindings[activeContext];

    for (const meta of actionsMeta) {
      const row = el('div', 'ogt2-kb-row');
      row.dataset['testid'] = `keybindings-row-${activeContext}-${meta.action}`;

      const labelEl = el('span', 'ogt2-kb-action-label', meta.label);
      const slotsWrap = el('div', 'ogt2-kb-slots');

      const codes = contextMap[meta.action] ?? [];
      const slotCount = Math.max(2, codes.length);

      for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
        const code = codes[slotIndex];
        const isCapturingThis =
          capture !== null &&
          capture.context === activeContext &&
          capture.action === meta.action &&
          capture.slotIndex === slotIndex;

        const slotGroup = el('div', 'ogt2-kb-slot-group');
        const slotBtn = el(
          'button',
          `ogt2-button ogt2-button-subtle ogt2-kb-slot-btn${isCapturingThis ? ' is-capturing' : ''}${code === undefined ? ' is-empty' : ''}`,
          isCapturingThis
            ? 'Press key…'
            : code !== undefined
              ? formatKeyCodeLabel(code)
              : '+ Bind',
        );
        slotBtn.type = 'button';
        slotBtn.dataset['testid'] = `keybindings-slot-${activeContext}-${meta.action}-${String(slotIndex)}`;
        slotBtn.title = code !== undefined ? `${meta.label}: ${code}` : `Bind secondary key for ${meta.label}`;
        slotBtn.setAttribute(
          'aria-label',
          code !== undefined
            ? `${meta.label} slot ${String(slotIndex + 1)}: ${formatKeyCodeLabel(code)} (${code}). Click to rebind.`
            : `${meta.label} slot ${String(slotIndex + 1)}: unbound. Click to bind.`,
        );
        slotBtn.addEventListener('click', () => {
          startCapture(activeContext, meta.action, slotIndex);
        });
        slotGroup.append(slotBtn);

        if (code !== undefined && codes.length > 1) {
          const removeBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-kb-remove-btn', '×');
          removeBtn.type = 'button';
          removeBtn.dataset['testid'] = `keybindings-remove-${activeContext}-${meta.action}-${String(slotIndex)}`;
          removeBtn.title = `Remove ${code}`;
          removeBtn.setAttribute(
            'aria-label',
            `Remove ${formatKeyCodeLabel(code)} from ${meta.label}`,
          );
          removeBtn.addEventListener('click', () => {
            const next = removeActionKeySlot(bindings, activeContext, meta.action, slotIndex);
            commitBindings(next, {
              tone: 'ok',
              message: `Removed ${formatKeyCodeLabel(code)} (${code}) from ${meta.label}.`,
            });
          });
          slotGroup.append(removeBtn);
        }

        slotsWrap.append(slotGroup);
      }

      row.append(labelEl, slotsWrap);
      listWrap.append(row);
    }
  };

  const onWindowKeyDownCapture = (event: KeyboardEvent): void => {
    if (!open || disposed) {
      return;
    }

    if (capture === null) {
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
      }
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const validation = evaluateKeyCapture({
      code: event.code,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
    });

    if (!validation.ok) {
      if (validation.reason === 'repeat') {
        return;
      }
      feedback = {
        tone: 'error',
        message: validation.message,
      };
      renderNotice();
      return;
    }

    const activeCap = capture;
    const res = rebindActionKey(bindings, {
      context: activeCap.context,
      action: activeCap.action,
      slotIndex: activeCap.slotIndex,
      code: validation.code,
      conflictStrategy: 'warn',
    });

    if (res.ok) {
      commitBindings(res.bindings, {
        tone: 'ok',
        message: `Bound ${formatKeyCodeLabel(validation.code)} (${validation.code}) to ${getActionLabel(activeCap.context, activeCap.action)}.`,
      });
      return;
    }

    if (res.reason === 'conflict') {
      capture = null;
      pendingConflict = {
        context: activeCap.context,
        action: activeCap.action,
        slotIndex: activeCap.slotIndex,
        code: validation.code,
        conflicts: res.conflicts,
        message: res.message,
      };
      feedback = null;
      render();
      const replaceBtn = noticeActionsEl.querySelector<HTMLButtonElement>(
        '[data-testid="keybindings-conflict-replace"]',
      );
      replaceBtn?.focus();
      return;
    }

    feedback = {
      tone: 'error',
      message: res.message,
    };
    renderNotice();
  };

  const openModal = (initialContext?: InputContext): void => {
    if (disposed) {
      return;
    }
    if (initialContext !== undefined) {
      activeContext = initialContext;
    }
    bindings = cloneInputBindings(inputManager.getBindings());
    capture = null;
    pendingConflict = null;
    feedback = null;

    if (!open) {
      previousFocusedElement =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      open = true;
      backdrop.hidden = false;
      inputManager.releaseAll();
      window.addEventListener('keydown', onWindowKeyDownCapture, true);
      onOpenChange?.(true);
    }

    render();
    tabButtons.get(activeContext)?.focus();
  };

  const closeModal = (): void => {
    if (!open || disposed) {
      return;
    }
    open = false;
    capture = null;
    pendingConflict = null;
    feedback = null;
    backdrop.hidden = true;
    window.removeEventListener('keydown', onWindowKeyDownCapture, true);
    inputManager.releaseAll();
    onOpenChange?.(false);
    if (previousFocusedElement !== null && previousFocusedElement.isConnected) {
      previousFocusedElement.focus({ preventScroll: true });
    }
    previousFocusedElement = null;
  };

  backdrop.addEventListener('click', (event: MouseEvent) => {
    if (event.target === backdrop) {
      closeModal();
    }
  });
  closeTopBtn.addEventListener('click', closeModal);
  doneBtn.addEventListener('click', closeModal);

  resetContextBtn.addEventListener('click', () => {
    const next = resetContextBindings(bindings, activeContext);
    const tabLabel = CONTEXT_TABS.find((t) => t.context === activeContext)?.label ?? activeContext;
    commitBindings(next, {
      tone: 'ok',
      message: `Reset ${tabLabel} bindings to §1.6 defaults.`,
    });
  });

  resetAllBtn.addEventListener('click', () => {
    const next = resetAllBindings();
    commitBindings(next, {
      tone: 'ok',
      message: 'Reset all contexts to §1.6 default bindings.',
    });
  });

  return {
    open: openModal,
    close: closeModal,
    isOpen(): boolean {
      return open;
    },
    syncBindings(nextBindings: InputBindings): void {
      if (disposed) {
        return;
      }
      bindings = cloneInputBindings(nextBindings);
      if (open) {
        capture = null;
        pendingConflict = null;
        render();
      }
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      if (open) {
        window.removeEventListener('keydown', onWindowKeyDownCapture, true);
        open = false;
      }
      disposed = true;
      backdrop.remove();
    },
  };
}
