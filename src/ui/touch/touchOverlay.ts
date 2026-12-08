import type { InputAction, InputManager } from '../../core/input';
import type { TouchControlsVisibilityMode } from '../../io';
import type { TransmissionMode } from '../../physics';
import {
  TouchInputController,
  detectTouchCapabilities,
  resolveTouchControlsVisible,
} from './touchController';

export interface TouchOverlayMountOptions {
  readonly container: HTMLElement;
  readonly inputManager: InputManager;
  readonly initialMode: TouchControlsVisibilityMode;
  readonly initialTransmissionMode?: TransmissionMode;
  readonly onUserGesture?: () => void;
}

export interface TouchOverlayHandle {
  setMode(mode: TouchControlsVisibilityMode): void;
  setActive(active: boolean): void;
  setTransmissionMode(mode: TransmissionMode): void;
  releaseAll(): void;
  isVisible(): boolean;
  dispose(): void;
}

interface TouchButtonSpec {
  readonly action: InputAction;
  readonly label: string;
  readonly ariaLabel: string;
  readonly testId: string;
  readonly className: string;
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
 * Multi-touch on-screen Drive controls overlay (`M12.4`):
 * Left/Right steering, Throttle, Brake/Reverse, Handbrake, Manual-only Shift Up/Down,
 * Camera, Reset, and Pause — all feeding `InputManager` actions via `TouchInputController`
 * with `touch-action: none`, `preventDefault()`, and full release on cancel/blur/hide.
 */
export function mountTouchOverlay(options: TouchOverlayMountOptions): TouchOverlayHandle {
  const { container, inputManager, onUserGesture } = options;

  let mode: TouchControlsVisibilityMode = options.initialMode;
  let active = false;
  let transmissionMode: TransmissionMode = options.initialTransmissionMode ?? 'auto';
  let visible = false;
  let disposed = false;

  const root = el('div', 'ogt2-touch-overlay');
  root.dataset['testid'] = 'drive-touch-overlay';
  root.setAttribute('aria-label', 'On-screen touch controls');
  root.hidden = true;

  const buttonsByAction = new Map<InputAction, HTMLButtonElement>();
  const cleanups: (() => void)[] = [];

  const controller = new TouchInputController({
    inputManager,
    sourcePrefix: 'touch-drive',
    onActiveActionsChange(activeSet): void {
      for (const [action, btn] of buttonsByAction.entries()) {
        const pressed = activeSet.has(action);
        btn.classList.toggle('is-pressed', pressed);
        btn.setAttribute('aria-pressed', String(pressed));
      }
    },
  });

  const supportsPointerEvents = typeof window !== 'undefined' && 'PointerEvent' in window;

  const createTouchButton = (spec: TouchButtonSpec): HTMLButtonElement => {
    const btn = el('button', `ogt2-touch-btn ${spec.className}`, spec.label);
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.dataset['testid'] = spec.testId;
    btn.dataset['action'] = spec.action;
    btn.setAttribute('aria-label', spec.ariaLabel);
    btn.setAttribute('aria-pressed', 'false');
    buttonsByAction.set(spec.action, btn);

    const onContextMenu = (event: Event): void => {
      event.preventDefault();
    };
    btn.addEventListener('contextmenu', onContextMenu);
    cleanups.push(() => btn.removeEventListener('contextmenu', onContextMenu));

    if (supportsPointerEvents) {
      const onPointerDown = (event: PointerEvent): void => {
        if (event.pointerType === 'mouse' && event.button !== 0) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onUserGesture?.();
        try {
          btn.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic events or unsupported environments may reject pointer capture.
        }
        controller.press(`p:${String(event.pointerId)}`, spec.action);
      };

      const onPointerEnd = (event: PointerEvent): void => {
        event.preventDefault();
        controller.release(`p:${String(event.pointerId)}`);
      };

      const onPointerCancel = (event: PointerEvent): void => {
        event.preventDefault();
        controller.releaseAll();
      };

      btn.addEventListener('pointerdown', onPointerDown);
      btn.addEventListener('pointerup', onPointerEnd);
      btn.addEventListener('pointercancel', onPointerCancel);
      btn.addEventListener('lostpointercapture', onPointerEnd);
      cleanups.push(() => {
        btn.removeEventListener('pointerdown', onPointerDown);
        btn.removeEventListener('pointerup', onPointerEnd);
        btn.removeEventListener('pointercancel', onPointerCancel);
        btn.removeEventListener('lostpointercapture', onPointerEnd);
      });
    } else {
      const onTouchStart = (event: TouchEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        onUserGesture?.();
        for (let i = 0; i < event.changedTouches.length; i += 1) {
          const t = event.changedTouches.item(i);
          if (t !== null) {
            controller.press(`t:${String(t.identifier)}`, spec.action);
          }
        }
      };

      const onTouchEnd = (event: TouchEvent): void => {
        event.preventDefault();
        for (let i = 0; i < event.changedTouches.length; i += 1) {
          const t = event.changedTouches.item(i);
          if (t !== null) {
            controller.release(`t:${String(t.identifier)}`);
          }
        }
      };

      const onTouchCancel = (event: TouchEvent): void => {
        event.preventDefault();
        controller.releaseAll();
      };

      btn.addEventListener('touchstart', onTouchStart, { passive: false });
      btn.addEventListener('touchend', onTouchEnd, { passive: false });
      btn.addEventListener('touchcancel', onTouchCancel, { passive: false });
      cleanups.push(() => {
        btn.removeEventListener('touchstart', onTouchStart);
        btn.removeEventListener('touchend', onTouchEnd);
        btn.removeEventListener('touchcancel', onTouchCancel);
      });
    }

    return btn;
  };

  // Top utility strip: Camera, Reset, Pause
  const utilityBar = el('div', 'ogt2-touch-utility');
  const camBtn = createTouchButton({
    action: 'cameraNext',
    label: 'CAM',
    ariaLabel: 'Switch camera view',
    testId: 'touch-btn-camera',
    className: 'ogt2-touch-btn-util',
  });
  const resetBtn = createTouchButton({
    action: 'resetCar',
    label: 'RESET',
    ariaLabel: 'Reset car to track',
    testId: 'touch-btn-reset',
    className: 'ogt2-touch-btn-util',
  });
  const pauseBtn = createTouchButton({
    action: 'pause',
    label: 'PAUSE',
    ariaLabel: 'Pause race',
    testId: 'touch-btn-pause',
    className: 'ogt2-touch-btn-util',
  });
  utilityBar.append(camBtn, resetBtn, pauseBtn);

  // Bottom driving clusters: Left steering | Right pedals + manual shifters
  const controlsRow = el('div', 'ogt2-touch-clusters');

  const steerCluster = el('div', 'ogt2-touch-cluster ogt2-touch-steer');
  const leftBtn = createTouchButton({
    action: 'steerLeft',
    label: '◀',
    ariaLabel: 'Steer left',
    testId: 'touch-btn-left',
    className: 'ogt2-touch-btn-steer',
  });
  const rightBtn = createTouchButton({
    action: 'steerRight',
    label: '▶',
    ariaLabel: 'Steer right',
    testId: 'touch-btn-right',
    className: 'ogt2-touch-btn-steer',
  });
  steerCluster.append(leftBtn, rightBtn);

  const rightCluster = el('div', 'ogt2-touch-cluster ogt2-touch-pedals-wrap');

  const shiftRow = el('div', 'ogt2-touch-shift-row');
  shiftRow.dataset['testid'] = 'touch-shift-row';
  const shiftDownBtn = createTouchButton({
    action: 'gearDown',
    label: 'SHIFT −',
    ariaLabel: 'Shift down',
    testId: 'touch-btn-shift-down',
    className: 'ogt2-touch-btn-shift',
  });
  const shiftUpBtn = createTouchButton({
    action: 'gearUp',
    label: 'SHIFT +',
    ariaLabel: 'Shift up',
    testId: 'touch-btn-shift-up',
    className: 'ogt2-touch-btn-shift',
  });
  shiftRow.append(shiftDownBtn, shiftUpBtn);
  shiftRow.hidden = transmissionMode !== 'manual';

  const pedalRow = el('div', 'ogt2-touch-pedal-row');
  const handbrakeBtn = createTouchButton({
    action: 'handbrake',
    label: 'HB',
    ariaLabel: 'Handbrake',
    testId: 'touch-btn-handbrake',
    className: 'ogt2-touch-btn-handbrake',
  });
  const brakeBtn = createTouchButton({
    action: 'brake',
    label: 'BRAKE',
    ariaLabel: 'Brake and reverse',
    testId: 'touch-btn-brake',
    className: 'ogt2-touch-btn-brake',
  });
  const throttleBtn = createTouchButton({
    action: 'throttle',
    label: 'GAS',
    ariaLabel: 'Throttle',
    testId: 'touch-btn-throttle',
    className: 'ogt2-touch-btn-throttle',
  });
  pedalRow.append(handbrakeBtn, brakeBtn, throttleBtn);

  rightCluster.append(shiftRow, pedalRow);
  controlsRow.append(steerCluster, rightCluster);

  root.append(utilityBar, controlsRow);
  container.append(root);

  const syncVisibility = (): void => {
    if (disposed) {
      return;
    }
    const shouldShow = active && resolveTouchControlsVisible(mode, detectTouchCapabilities());
    visible = shouldShow;
    root.hidden = !shouldShow;
    if (!shouldShow) {
      controller.releaseAll();
    }
  };

  const onWindowBlur = (): void => {
    controller.releaseAll();
  };
  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      controller.releaseAll();
    }
  };
  const onGlobalTouchCancel = (): void => {
    controller.releaseAll();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('touchcancel', onGlobalTouchCancel);
    cleanups.push(() => {
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('touchcancel', onGlobalTouchCancel);
    });

    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(pointer: coarse)');
      const onMediaChange = (): void => {
        syncVisibility();
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onMediaChange);
        cleanups.push(() => mql.removeEventListener('change', onMediaChange));
      }
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
  }

  return {
    setMode(nextMode: TouchControlsVisibilityMode): void {
      mode = nextMode;
      syncVisibility();
    },
    setActive(nextActive: boolean): void {
      active = nextActive;
      syncVisibility();
    },
    setTransmissionMode(nextTrans: TransmissionMode): void {
      transmissionMode = nextTrans;
      const isManual = nextTrans === 'manual';
      shiftRow.hidden = !isManual;
      if (!isManual) {
        controller.releaseAction('gearUp');
        controller.releaseAction('gearDown');
      }
    },
    releaseAll(): void {
      controller.releaseAll();
    },
    isVisible(): boolean {
      return visible;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      controller.dispose();
      for (const cleanup of cleanups) {
        cleanup();
      }
      cleanups.length = 0;
      root.remove();
    },
  };
}
