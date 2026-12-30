import type { ReasoningMode } from './types.js';

export const REASONING_BUDGET_PRESETS = ['small', 'medium', 'large'] as const;
export type ReasoningBudgetPreset = (typeof REASONING_BUDGET_PRESETS)[number];

export const REASONING_MODE_LADDER: readonly ReasoningMode[] = [
  'off',
  'low',
  'medium',
  'high',
] as const;

const PRESET_STEP_DELTA: Record<ReasoningBudgetPreset, number> = {
  large: 0,
  medium: -1,
  small: -2,
};

/**
 * Shifts a capability's baseline reasoning mode along the ladder according to the
 * global ReasoningBudgetPreset (inspired by pstack /setup-pstack).
 *
 * - `large` preserves the baseline effort.
 * - `medium` lowers effort by 1 step.
 * - `small` lowers effort by 2 steps (clamped at `off`).
 * - An explicit user-pinned mode ALWAYS takes precedence and is never overwritten.
 */
export function resolveEffectiveReasoningMode(
  baseMode: ReasoningMode,
  preset: ReasoningBudgetPreset = 'large',
  pinnedMode?: ReasoningMode | null,
): ReasoningMode {
  if (pinnedMode) return pinnedMode;
  const idx = REASONING_MODE_LADDER.indexOf(baseMode);
  if (idx < 0) return 'off';
  const targetIdx = Math.max(
    0,
    Math.min(REASONING_MODE_LADDER.length - 1, idx + PRESET_STEP_DELTA[preset]),
  );
  return REASONING_MODE_LADDER[targetIdx]!;
}

export interface ReconcileDefaultedMapInput<T extends string> {
  current: Record<string, T>;
  oldDefaults: Record<string, T>;
  newDefaults: Record<string, T>;
  retiredKeys?: readonly string[];
  currentDefaultsVersion: number;
  targetDefaultsVersion: number;
}

export interface ReconcileDefaultedMapResult<T extends string> {
  resolved: Record<string, T>;
  replacedKeys: string[];
  preservedUserKeys: string[];
  droppedRetiredKeys: string[];
  defaultsVersion: number;
}

/**
 * Version-aware default reconciliation (inspired by pstack `# defaults: N` migration):
 * When upgrading shipped defaults, replaces values that match recognized prior defaults
 * while preserving every value the user intentionally customized, and drops retired keys.
 */
export function reconcileDefaultedRoleMap<T extends string>(
  input: ReconcileDefaultedMapInput<T>,
): ReconcileDefaultedMapResult<T> {
  const retiredSet = new Set(input.retiredKeys ?? []);
  const resolved: Record<string, T> = {};
  const replacedKeys: string[] = [];
  const preservedUserKeys: string[] = [];
  const droppedRetiredKeys: string[] = [];

  const needsUpgrade = input.currentDefaultsVersion < input.targetDefaultsVersion;

  for (const [key, val] of Object.entries(input.current)) {
    if (retiredSet.has(key)) {
      droppedRetiredKeys.push(key);
      continue;
    }
    const newDef = input.newDefaults[key];
    const oldDef = input.oldDefaults[key];
    if (needsUpgrade && newDef !== undefined && oldDef !== undefined && val === oldDef && val !== newDef) {
      resolved[key] = newDef;
      replacedKeys.push(key);
    } else {
      resolved[key] = val;
      if (newDef !== undefined && val !== newDef) {
        preservedUserKeys.push(key);
      }
    }
  }

  for (const [key, newDef] of Object.entries(input.newDefaults)) {
    if (!(key in resolved)) {
      resolved[key] = newDef;
    }
  }

  return {
    resolved,
    replacedKeys: replacedKeys.sort(),
    preservedUserKeys: preservedUserKeys.sort(),
    droppedRetiredKeys: droppedRetiredKeys.sort(),
    defaultsVersion: Math.max(input.currentDefaultsVersion, input.targetDefaultsVersion),
  };
}
