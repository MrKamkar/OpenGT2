/**
 * Pure informational legal-file help modal (`M12.5`, ROADMAP §1.2 / §1.5).
 *
 * Explains that OpenGT2 bundles zero game assets, is unaffiliated with Sony/Polyphony Digital,
 * and requires dumping `GT2.VOL` locally from the user's own legally owned PS1 disc.
 * Strictly zero external URLs or links to ROMs, ISOs, or download sites.
 */

export interface LegalHelpSection {
  readonly id: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly bullets?: readonly string[];
}

export const LEGAL_HELP_TITLE = 'How to Obtain GT2.VOL Legally';

export const LEGAL_HELP_SUMMARY =
  'OpenGT2 contains zero game assets and runs 100% locally in your browser from your own legal copy of Gran Turismo 2.';

export const LEGAL_HELP_SECTIONS: readonly LegalHelpSection[] = [
  {
    id: 'no-assets',
    heading: 'Zero Bundled Game Data & Legal Independence',
    paragraphs: [
      'OpenGT2 Web Engine is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by Sony Interactive Entertainment or Polyphony Digital.',
      'This repository and web application contain zero copyrighted game models, textures, tracks, audio banks, or database tables. Every asset is decoded at runtime from the GT2.VOL archive you provide.',
    ],
  },
  {
    id: 'dump-from-disc',
    heading: 'Extracting GT2.VOL From Your Own PS1 Disc',
    paragraphs: [
      'To use OpenGT2 legally, copy GT2.VOL directly from a physical PlayStation 1 Gran Turismo 2 disc that you legally own (Simulation / GT Mode Disc 2 is recommended for full car, track, and database support):',
    ],
    bullets: [
      'Insert your original Gran Turismo 2 PS1 disc into a standard PC CD/DVD/Blu-ray optical drive.',
      'Open the disc in your operating system file manager (Windows Explorer, macOS Finder, or Linux file manager) — GT2.VOL resides on the disc ISO 9660 filesystem.',
      'Copy GT2.VOL to a local folder on your computer. Do not rename a raw disc image (.bin/.iso/.cue) to .vol; OpenGT2 requires the GT2.VOL file starting with the "GTFS" archive header.',
      'Select or drag-and-drop your local GT2.VOL file into OpenGT2.',
    ],
  },
  {
    id: 'privacy-streaming',
    heading: '100% Local Processing & Memory Safety',
    paragraphs: [
      'Your GT2.VOL file never leaves your computer. OpenGT2 makes zero network uploads and loads zero external trackers or CDNs.',
      'Archives are accessed strictly via on-demand byte-range streaming (File.slice) inside Web Workers — the full ~500 MB file is never loaded wholly into RAM.',
    ],
  },
  {
    id: 'no-downloads',
    heading: 'No ROM / ISO Download Links',
    paragraphs: [
      'OpenGT2 does not host, link to, or assist in finding ROMs, ISOs, or copyrighted game files online. Please do not request or share copyrighted game files in project issues or pull requests.',
    ],
  },
];

export interface LegalHelpModalOptions {
  readonly container: HTMLElement;
  readonly onOpenChange?: (open: boolean) => void;
}

export interface LegalHelpModalHandle {
  open(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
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

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Mounts a keyboard- and screen-reader-accessible informational dialog explaining how to
 * obtain `GT2.VOL` legally from a user-owned PS1 disc.
 */
export function mountLegalHelpModal(options: LegalHelpModalOptions): LegalHelpModalHandle {
  const { container, onOpenChange } = options;

  let open = false;
  let disposed = false;
  let previousFocusedElement: HTMLElement | null = null;

  const backdrop = el('div', 'ogt2-kb-backdrop ogt2-help-backdrop');
  backdrop.dataset['testid'] = 'legal-help-modal';
  backdrop.hidden = true;

  const dialog = el('section', 'ogt2-kb-dialog ogt2-help-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ogt2-legal-help-title');
  dialog.setAttribute('aria-describedby', 'ogt2-legal-help-summary');
  dialog.tabIndex = -1;

  const header = el('header', 'ogt2-kb-header');
  const headerText = el('div', 'ogt2-kb-header-text');
  const titleEl = el('h2', 'ogt2-kb-title', LEGAL_HELP_TITLE);
  titleEl.id = 'ogt2-legal-help-title';
  const summaryEl = el('p', 'ogt2-kb-subtitle', LEGAL_HELP_SUMMARY);
  summaryEl.id = 'ogt2-legal-help-summary';
  headerText.append(titleEl, summaryEl);

  const closeTopBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-kb-close', 'Close');
  closeTopBtn.type = 'button';
  closeTopBtn.dataset['testid'] = 'legal-help-close-btn';
  closeTopBtn.setAttribute('aria-label', 'Close legal file guide');
  header.append(headerText, closeTopBtn);

  const body = el('div', 'ogt2-help-body');
  body.dataset['testid'] = 'legal-help-body';

  for (const sectionData of LEGAL_HELP_SECTIONS) {
    const sec = el('section', 'ogt2-help-section');
    sec.dataset['section'] = sectionData.id;

    const heading = el('h3', 'ogt2-help-section-title', sectionData.heading);
    sec.append(heading);

    for (const para of sectionData.paragraphs) {
      sec.append(el('p', 'ogt2-help-text', para));
    }

    if (sectionData.bullets !== undefined && sectionData.bullets.length > 0) {
      const list = el('ol', 'ogt2-help-steps');
      for (const step of sectionData.bullets) {
        list.append(el('li', undefined, step));
      }
      sec.append(list);
    }

    body.append(sec);
  }

  const footer = el('footer', 'ogt2-kb-footer ogt2-help-footer');
  const footerNote = el(
    'span',
    'ogt2-help-footer-note',
    'Informational guide only — zero external links or hosted game files.',
  );
  const doneBtn = el('button', 'ogt2-button ogt2-button-primary', 'Understood');
  doneBtn.type = 'button';
  doneBtn.dataset['testid'] = 'legal-help-done-btn';
  footer.append(footerNote, doneBtn);

  dialog.append(header, body, footer);
  backdrop.append(dialog);
  container.append(backdrop);

  const getFocusableElements = (): HTMLElement[] =>
    Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (node) => !node.hidden && node.offsetParent !== null,
    );

  const onWindowKeyDownCapture = (event: KeyboardEvent): void => {
    if (!open || disposed) {
      return;
    }

    if (event.code === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      return;
    }

    if (event.code === 'Tab') {
      const focusable = getFocusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) {
        return;
      }
      if (event.shiftKey) {
        if (document.activeElement === first || !dialog.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  const openModal = (): void => {
    if (disposed) {
      return;
    }
    if (!open) {
      previousFocusedElement =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      open = true;
      backdrop.hidden = false;
      window.addEventListener('keydown', onWindowKeyDownCapture, true);
      onOpenChange?.(true);
    }
    doneBtn.focus({ preventScroll: true });
  };

  const closeModal = (): void => {
    if (!open || disposed) {
      return;
    }
    open = false;
    backdrop.hidden = true;
    window.removeEventListener('keydown', onWindowKeyDownCapture, true);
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

  return {
    open: openModal,
    close: closeModal,
    isOpen(): boolean {
      return open;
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
