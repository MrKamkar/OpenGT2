import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INPUT_BINDINGS,
  InputManager,
  attachDomInputBridge,
  evaluateKeyCapture,
  findIntraContextConflicts,
  formatKeyCodeLabel,
  rebindActionKey,
  removeActionKeySlot,
  resetAllBindings,
  resetContextBindings,
  validateBindings,
  type PreventableKeyEvent,
  type WindowInputTarget,
} from '../../src/core/input';
import { LocalStore, createMemoryKeyValueStorage } from '../../src/io';

describe('M12.9 — Key Rebinding Engine, Guardrails, Conflicts & Persistence', () => {
  it('rebinds actions per context by KeyboardEvent.code while preserving simultaneous dual bindings', () => {
    // Rebind primary throttle slot in race from KeyW -> KeyI while preserving ArrowUp secondary slot
    const res1 = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
      context: 'race',
      action: 'throttle',
      slotIndex: 0,
      code: 'KeyI',
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;

    expect(res1.bindings.race.throttle).toEqual(['KeyI', 'ArrowUp']);
    // Other contexts keep their original KeyW bindings untouched
    expect(res1.bindings.menu.menuUp).toEqual(['KeyW', 'ArrowUp']);
    expect(res1.bindings.viewer.orbitUp).toEqual(['KeyW', 'ArrowUp']);
    expect(res1.bindings.freecam.moveForward).toEqual(['KeyW', 'ArrowUp']);

    // Add a secondary binding for handbrake (Space -> Space + KeyB)
    const res2 = rebindActionKey(res1.bindings, {
      context: 'race',
      action: 'handbrake',
      slotIndex: 1,
      code: 'KeyB',
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.bindings.race.handbrake).toEqual(['Space', 'KeyB']);

    // Verify both simultaneous dual bindings drive InputManager cleanly
    const input = new InputManager({ initialContext: 'race', bindings: res2.bindings });
    input.handleKeyEvent({ type: 'keydown', code: 'KeyI', repeat: false });
    expect(input.isActionActive('throttle')).toBe(true);
    input.handleKeyEvent({ type: 'keydown', code: 'ArrowUp', repeat: false });
    input.handleKeyEvent({ type: 'keyup', code: 'KeyI', repeat: false });
    expect(input.isActionActive('throttle')).toBe(true);
    input.handleKeyEvent({ type: 'keyup', code: 'ArrowUp', repeat: false });
    expect(input.isActionActive('throttle')).toBe(false);

    // Removing secondary slot keeps primary slot playable, and refuses to remove the final slot
    const removedSecondary = removeActionKeySlot(res2.bindings, 'race', 'handbrake', 1);
    expect(removedSecondary.race.handbrake).toEqual(['Space']);
    const refusedLast = removeActionKeySlot(removedSecondary, 'race', 'handbrake', 0);
    expect(refusedLast.race.handbrake).toEqual(['Space']);

    // Friendly code labels
    expect(formatKeyCodeLabel('KeyI')).toBe('I');
    expect(formatKeyCodeLabel('ArrowUp')).toBe('↑');
    expect(formatKeyCodeLabel('Digit5')).toBe('5');
    expect(formatKeyCodeLabel('Space')).toBe('Space');
  });

  it('strictly rejects Ctrl, Alt, Meta, and OS modifier keys and any modifier-held capture event (§1.6)', () => {
    const forbiddenCodes = [
      'ControlLeft',
      'ControlRight',
      'AltLeft',
      'AltRight',
      'MetaLeft',
      'MetaRight',
      'OSLeft',
      'OSRight',
    ];

    for (const code of forbiddenCodes) {
      const cap = evaluateKeyCapture({ code });
      expect(cap.ok).toBe(false);
      if (!cap.ok) {
        expect(cap.reason).toBe('forbidden-modifier-key');
        expect(cap.message.length).toBeGreaterThan(10);
      }

      const rebind = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
        context: 'race',
        action: 'handbrake',
        slotIndex: 0,
        code,
      });
      expect(rebind.ok).toBe(false);
      if (!rebind.ok) {
        expect(rebind.reason).toBe('forbidden-modifier-key');
      }
      expect(rebind.bindings).toBe(DEFAULT_INPUT_BINDINGS);
    }

    // Pressing a normal key while Ctrl, Alt, or Meta is held MUST also be rejected
    for (const modEvent of [
      { code: 'KeyK', ctrlKey: true },
      { code: 'KeyK', altKey: true },
      { code: 'KeyK', metaKey: true },
    ]) {
      const cap = evaluateKeyCapture(modEvent);
      expect(cap.ok).toBe(false);
      if (!cap.ok) {
        expect(cap.reason).toBe('modifier-held');
        expect(cap.message).toContain('forbidden');
      }
    }

    // Repeated key events are ignored cleanly
    const rep = evaluateKeyCapture({ code: 'KeyK', repeat: true });
    expect(rep.ok).toBe(false);
    if (!rep.ok) {
      expect(rep.reason).toBe('repeat');
    }
  });

  it('detects intra-context conflicts while allowing the same code across different contexts', () => {
    // Intra-context conflict: trying to bind KeyW (already race.throttle) to race.handbrake
    const conflicts = findIntraContextConflicts(
      DEFAULT_INPUT_BINDINGS,
      'race',
      'handbrake',
      'KeyW',
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.conflictingAction).toBe('throttle');

    // Warn strategy rejects without mutating
    const warned = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
      context: 'race',
      action: 'handbrake',
      slotIndex: 0,
      code: 'KeyW',
      conflictStrategy: 'warn',
    });
    expect(warned.ok).toBe(false);
    if (!warned.ok) {
      expect(warned.reason).toBe('conflict');
      expect(warned.conflicts).toHaveLength(1);
      expect(warned.conflicts[0]?.conflictingAction).toBe('throttle');
    }
    expect(warned.bindings).toBe(DEFAULT_INPUT_BINDINGS);

    // Replace strategy cleanly moves KeyW from throttle (leaving ArrowUp) to handbrake with 0 conflicts
    const replaced = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
      context: 'race',
      action: 'handbrake',
      slotIndex: 0,
      code: 'KeyW',
      conflictStrategy: 'replace',
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.replacedConflicts).toHaveLength(1);
    expect(replaced.bindings.race.handbrake).toEqual(['KeyW']);
    expect(replaced.bindings.race.throttle).toEqual(['ArrowUp']);
    expect(validateBindings(replaced.bindings)).toEqual([]);

    // Cross-context allowance: binding KeyB to race.handbrake AND viewer.cameraNext AND freecam.freecamReset
    const r1 = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
      context: 'race',
      action: 'handbrake',
      slotIndex: 0,
      code: 'KeyB',
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const r2 = rebindActionKey(r1.bindings, {
      context: 'viewer',
      action: 'cameraNext',
      slotIndex: 0,
      code: 'KeyB',
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    const r3 = rebindActionKey(r2.bindings, {
      context: 'freecam',
      action: 'freecamReset',
      slotIndex: 0,
      code: 'KeyB',
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(validateBindings(r3.bindings)).toEqual([]);
  });

  it('resets individual contexts or all bindings and round-trips cleanly through LocalStore + InputManager', () => {
    const storage = createMemoryKeyValueStorage();
    const store = new LocalStore({ storage });

    // Customize race + viewer
    const step1 = rebindActionKey(DEFAULT_INPUT_BINDINGS, {
      context: 'race',
      action: 'gearUp',
      slotIndex: 0,
      code: 'KeyU',
    });
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;

    const step2 = rebindActionKey(step1.bindings, {
      context: 'viewer',
      action: 'cameraNext',
      slotIndex: 0,
      code: 'KeyV',
    });
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;

    // Persist through LocalStore and reload in a brand-new LocalStore + InputManager
    store.savePreferences({ keyBindings: step2.bindings });
    const reloadedPrefs = new LocalStore({ storage }).loadPreferences();
    expect(reloadedPrefs.keyBindings.race.gearUp).toEqual(['KeyU']);
    expect(reloadedPrefs.keyBindings.viewer.cameraNext).toEqual(['KeyV']);

    const input = new InputManager({
      initialContext: 'race',
      bindings: reloadedPrefs.keyBindings,
    });
    input.handleKeyEvent({ type: 'keydown', code: 'KeyU', repeat: false });
    expect(input.isActionActive('gearUp')).toBe(true);
    input.releaseAll();

    // Reset ONLY 'race' context -> viewer custom binding stays intact
    const raceReset = resetContextBindings(reloadedPrefs.keyBindings, 'race');
    expect(raceReset.race).toEqual(DEFAULT_INPUT_BINDINGS.race);
    expect(raceReset.viewer.cameraNext).toEqual(['KeyV']);

    // Reset ALL contexts -> matches §1.6 defaults everywhere
    const allReset = resetAllBindings();
    expect(allReset).toEqual(DEFAULT_INPUT_BINDINGS);
    expect(validateBindings(allReset)).toEqual([]);
  });

  it('suspends DomInputBridge keydown forwarding cleanly while key capture modal is open', () => {
    const input = new InputManager({ initialContext: 'race' });
    const keyDownListeners = new Set<(event: PreventableKeyEvent) => void>();

    const targetWindow: WindowInputTarget = {
      addEventListener(type: string, listener: ((event: PreventableKeyEvent) => void) | (() => void)) {
        if (type === 'keydown') {
          keyDownListeners.add(listener as (event: PreventableKeyEvent) => void);
        }
      },
      removeEventListener() {},
    };

    const bridge = attachDomInputBridge({
      inputManager: input,
      canvas: {
        focus() {},
        addEventListener() {},
        removeEventListener() {},
      },
      targetWindow,
      targetDocument: {
        activeElement: null,
        visibilityState: 'visible',
        addEventListener() {},
        removeEventListener() {},
      },
    });

    const fireKeyDown = (code: string): void => {
      for (const listener of keyDownListeners) {
        listener({ type: 'keydown', code, repeat: false, preventDefault() {} });
      }
    };

    // Normal press activates throttle
    fireKeyDown('KeyW');
    expect(input.isActionActive('throttle')).toBe(true);

    // Suspending bridge releases held keys and blocks captured keys from driving the game
    bridge.setSuspended(true);
    expect(input.isActionActive('throttle')).toBe(false);
    fireKeyDown('KeyW');
    expect(input.isActionActive('throttle')).toBe(false);

    // Resuming restores normal input dispatch
    bridge.setSuspended(false);
    fireKeyDown('KeyW');
    expect(input.isActionActive('throttle')).toBe(true);

    bridge.dispose();
  });
});
