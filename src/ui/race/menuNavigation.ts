import type { InputContext, InputManager } from '../../core/input';

/**
 * Rising-edge menu navigation triggers derived strictly from `InputManager` (`menu` context,
 * `KeyboardEvent.code`, simultaneous WASD + Arrow keys, `Enter`/`Space` confirm, `Esc`/`Backspace`
 * back per ROADMAP §1.6).
 */
export interface MenuActionEdges {
  readonly up: boolean;
  readonly down: boolean;
  readonly left: boolean;
  readonly right: boolean;
  readonly confirm: boolean;
  readonly back: boolean;
  /** Optional `KeyP` shortcut edge allowing Pause overlay to resume symmetrically with `P`. */
  readonly pauseKey: boolean;
}

export const EMPTY_MENU_EDGES: MenuActionEdges = Object.freeze({
  up: false,
  down: false,
  left: false,
  right: false,
  confirm: false,
  back: false,
  pauseKey: false,
});

/**
 * Switches `InputManager` cleanly between contexts (e.g. `menu <-> race`) while releasing all held
 * keys and analog axes so throttle/steering/menu actions can never stick across transitions (§1.6).
 */
export function transitionInputContext(
  inputManager: InputManager,
  nextContext: InputContext,
): void {
  inputManager.releaseAll();
  inputManager.setContext(nextContext);
}

/**
 * Pure, DOM-free rising-edge menu input controller driven exclusively by `InputManager` (`M10.7`).
 * Supports simultaneous WASD + Arrow navigation (`KeyW`/`ArrowUp`, `KeyS`/`ArrowDown`,
 * `KeyA`/`ArrowLeft`, `KeyD`/`ArrowRight`), `Enter`/`Space` confirm, and `Escape`/`Backspace` back.
 */
export class MenuInputController {
  private readonly inputManager: InputManager;
  private prevUp = false;
  private prevDown = false;
  private prevLeft = false;
  private prevRight = false;
  private prevConfirm = false;
  private prevBack = false;
  private prevPauseKey = false;

  public constructor(inputManager: InputManager) {
    this.inputManager = inputManager;
  }

  private isRacePauseShortcutPressed(): boolean {
    const bindings = this.inputManager.getBindings();
    const racePauseCodes = bindings.race.pause ?? [];
    const menuBackCodes = bindings.menu.menuBack ?? [];
    for (const code of racePauseCodes) {
      if (!menuBackCodes.includes(code) && this.inputManager.isCodePressed(code)) {
        return true;
      }
    }
    return false;
  }

  private consumeRacePauseShortcutPress(): boolean {
    const bindings = this.inputManager.getBindings();
    const racePauseCodes = bindings.race.pause ?? [];
    const menuBackCodes = bindings.menu.menuBack ?? [];
    let consumed = false;
    for (const code of racePauseCodes) {
      if (!menuBackCodes.includes(code) && this.inputManager.consumeCodePress(code)) {
        consumed = true;
      }
    }
    return consumed;
  }

  /**
   * Clears latched rising-edge states (and syncs to currently held keys when `syncCurrent` is true
   * so already-held keys cannot immediately fire a fresh edge).
   */
  public resetLatches(syncCurrent = false): void {
    if (syncCurrent && this.inputManager.getContext() === 'menu') {
      this.prevUp = this.inputManager.isActionActive('menuUp');
      this.prevDown = this.inputManager.isActionActive('menuDown');
      this.prevLeft = this.inputManager.isActionActive('menuLeft');
      this.prevRight = this.inputManager.isActionActive('menuRight');
      this.prevConfirm = this.inputManager.isActionActive('menuConfirm');
      this.prevBack = this.inputManager.isActionActive('menuBack');
      this.prevPauseKey = this.isRacePauseShortcutPressed();
      this.inputManager.clearPendingPresses();
      return;
    }
    this.prevUp = false;
    this.prevDown = false;
    this.prevLeft = false;
    this.prevRight = false;
    this.prevConfirm = false;
    this.prevBack = false;
    this.prevPauseKey = false;
  }

  /**
   * Atomically switches `InputManager` to `nextContext`, releases all held keys, and clears latches.
   */
  public switchContext(nextContext: InputContext): void {
    transitionInputContext(this.inputManager, nextContext);
    this.resetLatches(false);
  }

  /**
   * Polls `InputManager` and returns rising-edge menu actions.
   * Returns `EMPTY_MENU_EDGES` whenever `InputManager` is not in `'menu'` context.
   */
  public poll(): MenuActionEdges {
    if (this.inputManager.getContext() !== 'menu') {
      this.resetLatches(false);
      return EMPTY_MENU_EDGES;
    }

    const rawUp = this.inputManager.isActionActive('menuUp');
    const rawDown = this.inputManager.isActionActive('menuDown');
    const rawLeft = this.inputManager.isActionActive('menuLeft');
    const rawRight = this.inputManager.isActionActive('menuRight');
    const rawConfirm = this.inputManager.isActionActive('menuConfirm');
    const rawBack = this.inputManager.isActionActive('menuBack');
    const rawPauseKey = this.isRacePauseShortcutPressed();

    const latchedUp = this.inputManager.consumeActionPress('menuUp');
    const latchedDown = this.inputManager.consumeActionPress('menuDown');
    const latchedLeft = this.inputManager.consumeActionPress('menuLeft');
    const latchedRight = this.inputManager.consumeActionPress('menuRight');
    const latchedConfirm = this.inputManager.consumeActionPress('menuConfirm');
    const latchedBack = this.inputManager.consumeActionPress('menuBack');
    const latchedPauseKey = this.consumeRacePauseShortcutPress();

    const edges: MenuActionEdges = {
      up: (rawUp && !this.prevUp) || (latchedUp && (!this.prevUp || !rawUp)),
      down: (rawDown && !this.prevDown) || (latchedDown && (!this.prevDown || !rawDown)),
      left: (rawLeft && !this.prevLeft) || (latchedLeft && (!this.prevLeft || !rawLeft)),
      right: (rawRight && !this.prevRight) || (latchedRight && (!this.prevRight || !rawRight)),
      confirm: (rawConfirm && !this.prevConfirm) || (latchedConfirm && (!this.prevConfirm || !rawConfirm)),
      back: (rawBack && !this.prevBack) || (latchedBack && (!this.prevBack || !rawBack)),
      pauseKey:
        (rawPauseKey && !this.prevPauseKey) || (latchedPauseKey && (!this.prevPauseKey || !rawPauseKey)),
    };

    this.prevUp = rawUp;
    this.prevDown = rawDown;
    this.prevLeft = rawLeft;
    this.prevRight = rawRight;
    this.prevConfirm = rawConfirm;
    this.prevBack = rawBack;
    this.prevPauseKey = rawPauseKey;

    return edges;
  }
}
