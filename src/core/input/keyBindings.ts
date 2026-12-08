import {
  DEFAULT_INPUT_BINDINGS,
  INPUT_CONTEXTS,
  isForbiddenModifierCode,
  validateBindings,
} from './config';
import type {
  ContextBindings,
  InputAction,
  InputBindings,
  InputContext,
} from './types';

export interface ContextTabMeta {
  readonly context: InputContext;
  readonly label: string;
  readonly description: string;
}

export interface ActionBindingMeta {
  readonly action: InputAction;
  readonly label: string;
}

export const CONTEXT_TABS: readonly ContextTabMeta[] = Object.freeze([
  {
    context: 'race',
    label: 'Race / Drive',
    description: 'Vehicle driving, gears, camera, reset, and pause controls.',
  },
  {
    context: 'menu',
    label: 'Menu',
    description: 'Race Setup, Pause, and Results screen keyboard navigation.',
  },
  {
    context: 'viewer',
    label: 'Car Viewer',
    description: '3D Car Viewer orbital camera, zoom, and view presets.',
  },
  {
    context: 'freecam',
    label: 'Free Cam',
    description: 'Track Viewer and debug free-fly camera movement.',
  },
]);

export const CONTEXT_ACTION_METADATA: Readonly<
  Record<InputContext, readonly ActionBindingMeta[]>
> = Object.freeze({
  race: Object.freeze<readonly ActionBindingMeta[]>([
    { action: 'throttle', label: 'Throttle' },
    { action: 'brake', label: 'Brake / Reverse' },
    { action: 'steerLeft', label: 'Steer Left' },
    { action: 'steerRight', label: 'Steer Right' },
    { action: 'handbrake', label: 'Handbrake' },
    { action: 'gearUp', label: 'Shift Up (Manual)' },
    { action: 'gearDown', label: 'Shift Down (Manual)' },
    { action: 'cameraNext', label: 'Next Camera' },
    { action: 'resetCar', label: 'Reset Car' },
    { action: 'pause', label: 'Pause / Resume' },
    { action: 'mute', label: 'Mute Audio' },
  ]),
  menu: Object.freeze<readonly ActionBindingMeta[]>([
    { action: 'menuUp', label: 'Move Up' },
    { action: 'menuDown', label: 'Move Down' },
    { action: 'menuLeft', label: 'Move Left / Previous' },
    { action: 'menuRight', label: 'Move Right / Next' },
    { action: 'menuConfirm', label: 'Confirm / Select' },
    { action: 'menuBack', label: 'Back / Cancel' },
    { action: 'mute', label: 'Mute Audio' },
  ]),
  viewer: Object.freeze<readonly ActionBindingMeta[]>([
    { action: 'orbitLeft', label: 'Orbit Left' },
    { action: 'orbitRight', label: 'Orbit Right' },
    { action: 'orbitUp', label: 'Orbit Up' },
    { action: 'orbitDown', label: 'Orbit Down' },
    { action: 'zoomIn', label: 'Zoom In' },
    { action: 'zoomOut', label: 'Zoom Out' },
    { action: 'cameraNext', label: 'Next View Preset' },
    { action: 'mute', label: 'Mute Audio' },
  ]),
  freecam: Object.freeze<readonly ActionBindingMeta[]>([
    { action: 'moveForward', label: 'Move Forward' },
    { action: 'moveBackward', label: 'Move Backward' },
    { action: 'moveLeft', label: 'Strafe Left' },
    { action: 'moveRight', label: 'Strafe Right' },
    { action: 'moveUp', label: 'Move Up' },
    { action: 'moveDown', label: 'Move Down' },
    { action: 'freecamBoost', label: 'Speed Boost' },
    { action: 'freecamReset', label: 'Reset Camera' },
    { action: 'mute', label: 'Mute Audio' },
  ]),
});

const ACTION_LABELS_BY_CONTEXT = new Map<InputContext, Map<InputAction, string>>();
for (const ctx of INPUT_CONTEXTS) {
  const map = new Map<InputAction, string>();
  for (const meta of CONTEXT_ACTION_METADATA[ctx]) {
    map.set(meta.action, meta.label);
  }
  ACTION_LABELS_BY_CONTEXT.set(ctx, map);
}

export function getActionLabel(context: InputContext, action: InputAction): string {
  return ACTION_LABELS_BY_CONTEXT.get(context)?.get(action) ?? action;
}

export function cloneInputBindings(bindings: InputBindings): InputBindings {
  const cloneContext = (ctx: InputContext): ContextBindings => {
    const out: Partial<Record<InputAction, readonly string[]>> = {};
    for (const [action, codes] of Object.entries(bindings[ctx])) {
      if (codes !== undefined) {
        out[action as InputAction] = Object.freeze([...codes]);
      }
    }
    return Object.freeze(out);
  };
  return Object.freeze({
    menu: cloneContext('menu'),
    viewer: cloneContext('viewer'),
    freecam: cloneContext('freecam'),
    race: cloneContext('race'),
  });
}

const FRIENDLY_CODE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Space: 'Space',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Enter: 'Enter',
  NumpadEnter: 'Num Enter',
  ShiftLeft: 'L-Shift',
  ShiftRight: 'R-Shift',
  Equal: '+',
  Minus: '-',
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num -',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  Tab: 'Tab',
});

/**
 * Formats a physical `KeyboardEvent.code` into a concise human-readable label.
 */
export function formatKeyCodeLabel(code: string): string {
  const mapped = FRIENDLY_CODE_LABELS[code];
  if (mapped !== undefined) {
    return mapped;
  }
  if (code.startsWith('Key') && code.length === 4) {
    return code.slice(3);
  }
  if (code.startsWith('Digit') && code.length === 6) {
    return code.slice(5);
  }
  if (code.startsWith('Numpad') && code.length > 6) {
    return `Num ${code.slice(6)}`;
  }
  return code;
}

export interface KeyCaptureEvent {
  readonly code: string;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly repeat?: boolean;
}

export type KeyCaptureRejectionReason =
  | 'repeat'
  | 'invalid-code'
  | 'forbidden-modifier-key'
  | 'modifier-held';

export type KeyCaptureValidation =
  | { readonly ok: true; readonly code: string }
  | {
      readonly ok: false;
      readonly reason: KeyCaptureRejectionReason;
      readonly message: string;
    };

const VALID_CAPTURE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/**
 * Enforces ROADMAP §1.6 guardrails on key-capture events:
 * - Ignores key repeat events.
 * - Strictly forbids binding modifier keys (`ControlLeft/Right`, `AltLeft/Right`, `MetaLeft/Right`, `OSLeft/Right`).
 * - Strictly rejects any keypress while `ctrlKey`, `altKey`, or `metaKey` is held.
 */
export function evaluateKeyCapture(event: KeyCaptureEvent): KeyCaptureValidation {
  if (event.repeat === true) {
    return {
      ok: false,
      reason: 'repeat',
      message: 'Ignored repeated key event.',
    };
  }

  const code = typeof event.code === 'string' ? event.code.trim() : '';
  if (code.length === 0 || !VALID_CAPTURE_CODE_PATTERN.test(code)) {
    return {
      ok: false,
      reason: 'invalid-code',
      message: 'Unrecognized physical key code. Please press a standard keyboard key.',
    };
  }

  if (isForbiddenModifierCode(code)) {
    return {
      ok: false,
      reason: 'forbidden-modifier-key',
      message: `Cannot bind ${code}: Ctrl, Alt, and Meta/OS modifier keys are forbidden so browser shortcuts stay safe.`,
    };
  }

  if (event.ctrlKey === true || event.altKey === true || event.metaKey === true) {
    return {
      ok: false,
      reason: 'modifier-held',
      message:
        'Cannot bind a key while Ctrl, Alt, or Meta is held: browser shortcut combinations are forbidden.',
    };
  }

  return { ok: true, code };
}

export interface IntraContextConflict {
  readonly context: InputContext;
  readonly code: string;
  readonly conflictingAction: InputAction;
  readonly conflictingActionLabel: string;
}

/**
 * Finds all actions within the SAME `context` (excluding `targetAction`) that currently bind `code`.
 * Bindings in OTHER contexts are intentionally NOT conflicts (§1.6).
 */
export function findIntraContextConflicts(
  bindings: InputBindings,
  context: InputContext,
  targetAction: InputAction,
  code: string,
): readonly IntraContextConflict[] {
  const conflicts: IntraContextConflict[] = [];
  const contextMap = bindings[context];
  for (const [rawAction, codes] of Object.entries(contextMap)) {
    const action = rawAction as InputAction;
    if (action === targetAction || codes === undefined) {
      continue;
    }
    if (codes.includes(code)) {
      conflicts.push({
        context,
        code,
        conflictingAction: action,
        conflictingActionLabel: getActionLabel(context, action),
      });
    }
  }
  return conflicts;
}

export type RebindConflictStrategy = 'warn' | 'replace';

export interface RebindActionRequest {
  readonly context: InputContext;
  readonly action: InputAction;
  /** Zero-based binding slot (0 = primary, 1 = secondary dual binding). */
  readonly slotIndex: number;
  readonly code: string;
  readonly conflictStrategy?: RebindConflictStrategy;
}

export type RebindActionResult =
  | {
      readonly ok: true;
      readonly bindings: InputBindings;
      readonly replacedConflicts: readonly IntraContextConflict[];
    }
  | {
      readonly ok: false;
      readonly reason: 'forbidden-modifier-key' | 'invalid-code' | 'unknown-action' | 'conflict';
      readonly message: string;
      readonly conflicts: readonly IntraContextConflict[];
      readonly bindings: InputBindings;
    };

/**
 * Pure immutable key rebinding helper (`M12.9`):
 * - Uses physical `KeyboardEvent.code` and preserves simultaneous dual bindings (e.g. WASD + Arrows).
 * - Rejects forbidden modifier codes (`Ctrl`/`Alt`/`Meta`/`OS`).
 * - Detects intra-context conflicts (`conflictStrategy: 'warn'` reports without mutating;
 *   `'replace'` unbinds the conflicting code from other actions in the same context first).
 * - Allows reusing the same `code` across different contexts.
 */
export function rebindActionKey(
  bindings: InputBindings,
  request: RebindActionRequest,
): RebindActionResult {
  const { context, action, slotIndex, code, conflictStrategy = 'warn' } = request;

  const captureCheck = evaluateKeyCapture({ code });
  if (!captureCheck.ok) {
    return {
      ok: false,
      reason:
        captureCheck.reason === 'forbidden-modifier-key'
          ? 'forbidden-modifier-key'
          : 'invalid-code',
      message: captureCheck.message,
      conflicts: [],
      bindings,
    };
  }

  if (DEFAULT_INPUT_BINDINGS[context][action] === undefined) {
    return {
      ok: false,
      reason: 'unknown-action',
      message: `Action "${action}" is not defined in context "${context}".`,
      conflicts: [],
      bindings,
    };
  }

  const conflicts = findIntraContextConflicts(bindings, context, action, captureCheck.code);
  if (conflicts.length > 0 && conflictStrategy === 'warn') {
    const conflictNames = conflicts.map((c) => c.conflictingActionLabel).join(', ');
    return {
      ok: false,
      reason: 'conflict',
      message: `${formatKeyCodeLabel(captureCheck.code)} (${captureCheck.code}) is already assigned to ${conflictNames} in this context.`,
      conflicts,
      bindings,
    };
  }

  const nextContext: Partial<Record<InputAction, readonly string[]>> = {};
  for (const [rawAction, rawCodes] of Object.entries(bindings[context])) {
    const act = rawAction as InputAction;
    if (rawCodes === undefined) {
      continue;
    }
    if (act === action) {
      continue;
    }
    if (conflictStrategy === 'replace' && rawCodes.includes(captureCheck.code)) {
      nextContext[act] = Object.freeze(rawCodes.filter((c) => c !== captureCheck.code));
    } else {
      nextContext[act] = Object.freeze([...rawCodes]);
    }
  }

  const currentCodes = [...(bindings[context][action] ?? [])];
  const clampedSlot = Math.max(0, Math.min(Math.trunc(slotIndex), currentCodes.length));
  if (clampedSlot < currentCodes.length) {
    currentCodes[clampedSlot] = captureCheck.code;
  } else {
    currentCodes.push(captureCheck.code);
  }

  // Deduplicate codes within the same action while preserving slot order
  const deduped: string[] = [];
  for (const c of currentCodes) {
    if (!deduped.includes(c)) {
      deduped.push(c);
    }
  }
  nextContext[action] = Object.freeze(deduped);

  const nextBindings: InputBindings = Object.freeze({
    ...cloneInputBindings(bindings),
    [context]: Object.freeze(nextContext),
  });

  // Assert §1.6 invariants (throws if a forbidden modifier somehow slipped through)
  validateBindings(nextBindings);

  return {
    ok: true,
    bindings: nextBindings,
    replacedConflicts: conflictStrategy === 'replace' ? conflicts : [],
  };
}

/**
 * Removes a binding slot from an action when at least one other binding remains (keeps actions playable).
 */
export function removeActionKeySlot(
  bindings: InputBindings,
  context: InputContext,
  action: InputAction,
  slotIndex: number,
): InputBindings {
  const existing = bindings[context][action];
  if (existing === undefined || existing.length <= 1) {
    return bindings;
  }
  if (slotIndex < 0 || slotIndex >= existing.length) {
    return bindings;
  }
  const updatedCodes = existing.filter((_, idx) => idx !== slotIndex);
  const nextContext: ContextBindings = Object.freeze({
    ...bindings[context],
    [action]: Object.freeze(updatedCodes),
  });
  return Object.freeze({
    ...cloneInputBindings(bindings),
    [context]: nextContext,
  });
}

/**
 * Resets a single context (`menu`, `viewer`, `freecam`, or `race`) back to §1.6 default bindings
 * while preserving custom bindings in all other contexts.
 */
export function resetContextBindings(
  bindings: InputBindings,
  context: InputContext,
): InputBindings {
  const defaults = cloneInputBindings(DEFAULT_INPUT_BINDINGS);
  return Object.freeze({
    ...cloneInputBindings(bindings),
    [context]: defaults[context],
  });
}

/**
 * Resets all four contexts back to §1.6 default bindings.
 */
export function resetAllBindings(): InputBindings {
  return cloneInputBindings(DEFAULT_INPUT_BINDINGS);
}
