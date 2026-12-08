import { describe, expect, it, vi } from 'vitest';
import {
  InputManager,
  attachDomInputBridge,
  type PreventableKeyEvent,
  type WindowInputTarget,
} from '../../src/core/input';
import { DriveControlAdapter } from '../../src/physics/driveControls';
import {
  TouchInputController,
  detectTouchCapabilities,
  resolveTouchControlsVisible,
} from '../../src/ui/touch';

describe('M12.4 — Touch / Mobile Virtual Input Pipeline & Visibility Policy', () => {
  it('routes multi-touch actions through InputManager and DriveControlAdapter with smoothing and speed sensitivity', () => {
    const input = new InputManager({ initialContext: 'race' });
    const touch = new TouchInputController({ inputManager: input });
    const adapter = new DriveControlAdapter({
      inputManager: input,
      gamepadProvider: () => [],
    });

    // Multi-touch: hold Throttle + Steer Right + Shift Up simultaneously
    expect(touch.press('p:1', 'throttle')).toBe(true);
    expect(touch.press('p:2', 'steerRight')).toBe(true);
    expect(touch.press('p:3', 'gearUp')).toBe(true);
    expect(touch.getActivePointerCount()).toBe(3);

    expect(input.isActionActive('throttle')).toBe(true);
    expect(input.isActionActive('steerRight')).toBe(true);
    expect(input.isActionActive('gearUp')).toBe(true);

    const frame1 = adapter.step(0.1, 0);
    expect(frame1.controls.throttle).toBeGreaterThan(0);
    // Screen right (+1) maps to negative physics steer (-1) via DriveControlAdapter
    expect(frame1.controls.steer).toBeLessThan(0);
    expect(frame1.edges.shiftUp).toBe(true);

    // Holding gearUp on the next frame must NOT re-trigger rising edge
    const frame2 = adapter.step(0.1, 0);
    expect(frame2.edges.shiftUp).toBe(false);
    expect(frame2.controls.throttle).toBeGreaterThan(frame1.controls.throttle);

    // Release shift up while keeping gas + right steer active
    touch.release('p:3');
    expect(input.isActionActive('gearUp')).toBe(false);
    expect(input.isActionActive('throttle')).toBe(true);
    expect(input.isActionActive('steerRight')).toBe(true);

    // Virtual action still works even if keyboard binding for throttle is empty
    input.setBindings({
      ...input.getBindings(),
      race: {
        ...input.getBindings().race,
        throttle: [],
      },
    });
    expect(input.isActionActive('throttle')).toBe(true);

    touch.dispose();
  });

  it('cancels opposing left+right and throttle+brake directions across touch and keyboard', () => {
    const input = new InputManager({ initialContext: 'race' });
    const touch = new TouchInputController({ inputManager: input });

    // Opposing touch left + touch right cancel to 0
    touch.press('p:left', 'steerLeft');
    touch.press('p:right', 'steerRight');
    expect(input.isActionActive('steerLeft')).toBe(false);
    expect(input.isActionActive('steerRight')).toBe(false);
    expect(input.getAxes().moveX).toBe(0);

    // Releasing left immediately activates right
    touch.release('p:left');
    expect(input.isActionActive('steerRight')).toBe(true);
    expect(input.getAxes().moveX).toBe(1);

    // Opposing keyboard left + touch right ALSO cancel to 0
    input.handleKeyEvent({ type: 'keydown', code: 'KeyA', repeat: false });
    expect(input.isActionActive('steerLeft')).toBe(false);
    expect(input.isActionActive('steerRight')).toBe(false);
    expect(input.getAxes().moveX).toBe(0);

    // Opposing touch throttle + brake cancel to 0
    touch.release('p:right');
    input.releaseAll();
    touch.press('p:gas', 'throttle');
    touch.press('p:brk', 'brake');
    expect(input.isActionActive('throttle')).toBe(false);
    expect(input.isActionActive('brake')).toBe(false);
    expect(input.getAxes().moveY).toBe(0);

    touch.dispose();
  });

  it('releases all virtual buttons cleanly on cancel, blur, visibilitychange, and race <-> menu transitions', () => {
    const input = new InputManager({ initialContext: 'race' });
    const onActiveChange = vi.fn();
    const touch = new TouchInputController({
      inputManager: input,
      onActiveActionsChange: onActiveChange,
    });

    // Wire minimal synthetic window/document to DomInputBridge to verify blur & visibilitychange
    const blurListeners = new Set<() => void>();
    const docListeners = new Map<string, Set<() => void>>();
    let visibilityState: DocumentVisibilityState = 'visible';

    const targetWindow: WindowInputTarget = {
      addEventListener(type: string, listener: ((event: PreventableKeyEvent) => void) | (() => void)) {
        if (type === 'blur') {
          blurListeners.add(listener as () => void);
        }
      },
      removeEventListener(
        type: string,
        listener: ((event: PreventableKeyEvent) => void) | (() => void),
      ) {
        if (type === 'blur') {
          blurListeners.delete(listener as () => void);
        }
      },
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
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(type: string, listener: () => void) {
          let set = docListeners.get(type);
          if (set === undefined) {
            set = new Set();
            docListeners.set(type, set);
          }
          set.add(listener);
        },
        removeEventListener(type: string, listener: () => void) {
          docListeners.get(type)?.delete(listener);
        },
      },
    });

    // 1) Window blur releases stuck throttle/steering
    touch.press('p:1', 'throttle');
    touch.press('p:2', 'steerLeft');
    input.update(0.2, 0);
    expect(input.getAxes().throttle).toBeGreaterThan(0);

    for (const cb of blurListeners) {
      cb();
    }
    expect(touch.getActivePointerCount()).toBe(0);
    expect(input.isActionActive('throttle')).toBe(false);
    expect(input.isActionActive('steerLeft')).toBe(false);
    expect(input.getAxes().throttle).toBe(0);
    expect(input.getAxes().steering).toBe(0);

    // 2) Document visibilitychange (hidden) releases all virtual controls
    touch.press('p:1', 'throttle');
    touch.press('p:2', 'handbrake');
    expect(input.isActionActive('throttle')).toBe(true);
    visibilityState = 'hidden';
    for (const cb of docListeners.get('visibilitychange') ?? []) {
      cb();
    }
    expect(touch.getActivePointerCount()).toBe(0);
    expect(input.isActionActive('throttle')).toBe(false);
    expect(input.isActionActive('handbrake')).toBe(false);
    visibilityState = 'visible';

    // 3) Context transition race -> menu -> race releases all active virtual buttons (zero stuck gas)
    touch.press('p:1', 'throttle');
    touch.press('p:2', 'steerRight');
    expect(input.isActionActive('throttle')).toBe(true);
    input.setContext('menu');
    expect(touch.getActivePointerCount()).toBe(0);
    expect(input.getVirtualActions()).toEqual([]);
    input.setContext('race');
    expect(input.isActionActive('throttle')).toBe(false);
    expect(input.isActionActive('steerRight')).toBe(false);

    // 4) Pointer cancel / releaseAll clears all active touches immediately
    touch.press('p:10', 'brake');
    touch.press('p:11', 'gearDown');
    touch.releaseAll();
    expect(touch.getActivePointerCount()).toBe(0);
    expect(input.isActionActive('brake')).toBe(false);
    expect(input.isActionActive('gearDown')).toBe(false);

    // 5) Releasing a single action (e.g. Manual -> Auto hides shift buttons) preserves throttle
    touch.press('p:1', 'throttle');
    touch.press('p:2', 'gearUp');
    touch.releaseAction('gearUp');
    expect(input.isActionActive('gearUp')).toBe(false);
    expect(input.isActionActive('throttle')).toBe(true);

    bridge.dispose();
    touch.dispose();
    expect(onActiveChange).toHaveBeenCalled();
  });

  it('resolves Auto / On / Off visibility policy accurately across mobile and desktop capability profiles', () => {
    const mobileTouch = detectTouchCapabilities(
      { matchMedia: (q) => ({ matches: q.includes('coarse') }) },
      { maxTouchPoints: 5 },
    );
    const desktopMouse = detectTouchCapabilities(
      { matchMedia: (q) => ({ matches: q.includes('fine') }) },
      { maxTouchPoints: 0 },
    );
    const hybridLaptop = detectTouchCapabilities(
      { matchMedia: (q) => ({ matches: q.includes('fine') }) },
      { maxTouchPoints: 10 },
    );
    const touchOnlyNoMedia = detectTouchCapabilities(null, { maxTouchPoints: 2 });

    // Auto: shown on touch/coarse devices, hidden on fine-pointer desktop & hybrid laptop by default
    expect(resolveTouchControlsVisible('auto', mobileTouch)).toBe(true);
    expect(resolveTouchControlsVisible('auto', touchOnlyNoMedia)).toBe(true);
    expect(resolveTouchControlsVisible('auto', desktopMouse)).toBe(false);
    expect(resolveTouchControlsVisible('auto', hybridLaptop)).toBe(false);

    // Explicit overrides always win
    expect(resolveTouchControlsVisible('on', desktopMouse)).toBe(true);
    expect(resolveTouchControlsVisible('on', hybridLaptop)).toBe(true);
    expect(resolveTouchControlsVisible('off', mobileTouch)).toBe(false);
    expect(resolveTouchControlsVisible('off', touchOnlyNoMedia)).toBe(false);
  });
});
