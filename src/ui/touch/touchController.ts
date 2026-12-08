import type { InputAction, InputManager } from '../../core/input';
import type { TouchControlsVisibilityMode } from '../../io';

export interface TouchCapabilitySnapshot {
  readonly hasCoarsePointer: boolean;
  readonly hasFinePointer: boolean;
  readonly maxTouchPoints: number;
}

export interface MediaQueryHostLike {
  matchMedia?(query: string): { readonly matches: boolean };
}

export interface NavigatorTouchLike {
  readonly maxTouchPoints?: number;
}

/**
 * Pure capability probe for touch / coarse-pointer devices (`M12.4`).
 * Accepts structural host interfaces so it can be unit-tested cleanly in Node.
 */
export function detectTouchCapabilities(
  targetWindow?: MediaQueryHostLike | null,
  targetNavigator?: NavigatorTouchLike | null,
): TouchCapabilitySnapshot {
  const win =
    targetWindow !== undefined
      ? targetWindow
      : typeof window !== 'undefined'
        ? (window as MediaQueryHostLike)
        : null;
  const nav =
    targetNavigator !== undefined
      ? targetNavigator
      : typeof navigator !== 'undefined'
        ? (navigator as NavigatorTouchLike)
        : null;

  let hasCoarsePointer = false;
  let hasFinePointer = false;
  if (win !== null && typeof win.matchMedia === 'function') {
    try {
      hasCoarsePointer = win.matchMedia('(pointer: coarse)').matches;
      hasFinePointer = win.matchMedia('(pointer: fine)').matches;
    } catch {
      hasCoarsePointer = false;
      hasFinePointer = false;
    }
  }

  const rawTouchPoints = nav?.maxTouchPoints;
  const maxTouchPoints =
    typeof rawTouchPoints === 'number' && Number.isFinite(rawTouchPoints) && rawTouchPoints > 0
      ? Math.trunc(rawTouchPoints)
      : 0;

  return {
    hasCoarsePointer,
    hasFinePointer,
    maxTouchPoints,
  };
}

/**
 * Visibility policy for on-screen touch controls (`M12.4`):
 * - `'on'`: always shown (e.g. testing on desktop or 2-in-1 devices).
 * - `'off'`: always hidden.
 * - `'auto'`: shown on touch / coarse-pointer devices, hidden on fine-pointer desktops by default.
 */
export function resolveTouchControlsVisible(
  mode: TouchControlsVisibilityMode,
  capabilities: TouchCapabilitySnapshot,
): boolean {
  if (mode === 'on') {
    return true;
  }
  if (mode === 'off') {
    return false;
  }
  return capabilities.hasCoarsePointer || (capabilities.maxTouchPoints > 0 && !capabilities.hasFinePointer);
}

export interface TouchInputControllerOptions {
  readonly inputManager: InputManager;
  readonly sourcePrefix?: string;
  readonly onActiveActionsChange?: (activeActions: ReadonlySet<InputAction>) => void;
}

/**
 * Pure, DOM-free multi-touch virtual input controller (`M12.4`).
 * Maps active pointer/touch tokens to `InputAction`s and routes every press/release strictly
 * through `InputManager.setVirtualAction()` (never bypassing `InputManager` or touching physics).
 */
export class TouchInputController {
  private readonly inputManager: InputManager;
  private readonly sourcePrefix: string;
  private readonly onActiveActionsChange:
    | ((activeActions: ReadonlySet<InputAction>) => void)
    | undefined;
  private readonly activePointers = new Map<string, InputAction>();
  private readonly unsubscribeReleaseAll: () => void;
  private disposed = false;

  public constructor(options: TouchInputControllerOptions) {
    this.inputManager = options.inputManager;
    this.sourcePrefix = options.sourcePrefix ?? 'touch';
    this.onActiveActionsChange = options.onActiveActionsChange;
    this.unsubscribeReleaseAll = this.inputManager.onReleaseAll(() => {
      if (this.activePointers.size === 0) {
        return;
      }
      this.activePointers.clear();
      this.emitActiveActions();
    });
  }

  private toSourceId(pointerToken: string): string {
    return `${this.sourcePrefix}:${pointerToken}`;
  }

  private emitActiveActions(): void {
    if (this.onActiveActionsChange === undefined) {
      return;
    }
    this.onActiveActionsChange(new Set(this.activePointers.values()));
  }

  /**
   * Presses `action` under multi-touch token `pointerToken`.
   * If the same token already holds another action, that prior action is released first.
   */
  public press(pointerToken: string, action: InputAction): boolean {
    if (this.disposed) {
      return false;
    }
    const previous = this.activePointers.get(pointerToken);
    if (previous === action) {
      return false;
    }
    const sourceId = this.toSourceId(pointerToken);
    if (previous !== undefined) {
      this.inputManager.setVirtualAction(previous, false, sourceId);
    }
    this.activePointers.set(pointerToken, action);
    this.inputManager.setVirtualAction(action, true, sourceId);
    this.emitActiveActions();
    return true;
  }

  /**
   * Releases the action held by `pointerToken` (invoked on `pointerup`, `pointercancel`,
   * `lostpointercapture`, `touchend`, or `touchcancel`).
   */
  public release(pointerToken: string): boolean {
    const previous = this.activePointers.get(pointerToken);
    if (previous === undefined) {
      return false;
    }
    this.activePointers.delete(pointerToken);
    this.inputManager.setVirtualAction(previous, false, this.toSourceId(pointerToken));
    this.emitActiveActions();
    return true;
  }

  /**
   * Releases all pointers currently holding `action` (e.g. when switching Manual -> Auto hides shift buttons).
   */
  public releaseAction(action: InputAction): boolean {
    let changed = false;
    for (const [token, heldAction] of [...this.activePointers.entries()]) {
      if (heldAction === action) {
        this.activePointers.delete(token);
        this.inputManager.setVirtualAction(action, false, this.toSourceId(token));
        changed = true;
      }
    }
    if (changed) {
      this.emitActiveActions();
    }
    return changed;
  }

  /**
   * Releases every active virtual button held by this controller (`blur`, `visibilitychange`,
   * overlay hide, or `race <-> menu` transition).
   */
  public releaseAll(): void {
    if (this.activePointers.size === 0) {
      return;
    }
    for (const [token, action] of this.activePointers.entries()) {
      this.inputManager.setVirtualAction(action, false, this.toSourceId(token));
    }
    this.activePointers.clear();
    this.emitActiveActions();
  }

  public getActivePointerCount(): number {
    return this.activePointers.size;
  }

  public isActionPressed(action: InputAction): boolean {
    for (const held of this.activePointers.values()) {
      if (held === action) {
        return true;
      }
    }
    return false;
  }

  public getActiveActions(): readonly InputAction[] {
    return [...new Set(this.activePointers.values())].sort();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseAll();
    this.unsubscribeReleaseAll();
  }
}
