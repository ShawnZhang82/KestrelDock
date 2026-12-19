/** Declarative, bounded language for hard node eligibility requirements and soft preferences. */
import {
  getNodeCapabilityKeyDefinition,
  isNodeCapabilityValueSafe,
  MAX_DYNAMIC_CAPABILITY_TTL_MS,
  MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
  isNodeCapabilityFactFresh,
  isNodeCapabilitySnapshotFresh,
  validateNodeCapabilitySnapshotV1,
  type NodeCapabilityEvidenceState,
  type NodeCapabilitySnapshotV1,
  type NodeCapabilityUnit,
  type NodeCapabilityValue,
} from './node-capabilities.js';

export const NODE_CAPABILITY_REQUIREMENT_SCHEMA_VERSION = 1 as const;
export const MAX_NODE_CAPABILITY_HARD_REQUIREMENTS = 32;
export const MAX_NODE_CAPABILITY_SOFT_PREFERENCES = 32;

export const NODE_CAPABILITY_REQUIREMENT_OPERATORS = [
  'exists', 'equals', 'not_equals', 'greater_than_or_equal', 'less_than_or_equal', 'contains', 'includes',
] as const;
export type NodeCapabilityRequirementOperator = (typeof NODE_CAPABILITY_REQUIREMENT_OPERATORS)[number];
export type NodeCapabilityMinimumEvidenceState = Extract<NodeCapabilityEvidenceState, 'declared' | 'probed' | 'verified'>;

export interface NodeCapabilityConditionV1 {
  key: string;
  operator: NodeCapabilityRequirementOperator;
  /** Omitted only for `exists`; string-list values are supported by equality operators. */
  value?: NodeCapabilityValue;
  unit: NodeCapabilityUnit;
  minimumEvidenceState: NodeCapabilityMinimumEvidenceState;
  /** Omitted means the maximum TTL for the key's static/dynamic class. */
  maxAgeMs?: number;
}

export interface NodeCapabilityHardRequirementV1 extends NodeCapabilityConditionV1 {}
export interface NodeCapabilitySoftPreferenceV1 extends NodeCapabilityConditionV1 { weight: number }

export interface NodeCapabilityRequirementSetV1 {
  schemaVersion: typeof NODE_CAPABILITY_REQUIREMENT_SCHEMA_VERSION;
  hardRequirements: NodeCapabilityHardRequirementV1[];
  softPreferences: NodeCapabilitySoftPreferenceV1[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isMinimumEvidenceState(value: unknown): value is NodeCapabilityMinimumEvidenceState {
  return value === 'declared' || value === 'probed' || value === 'verified';
}

function conditionValueMatches(
  value: unknown,
  operator: NodeCapabilityRequirementOperator,
  valueType: 'string' | 'number' | 'boolean' | 'string_list',
): boolean {
  if (operator === 'exists') return value === undefined;
  if (value === undefined || !isNodeCapabilityValueSafe(value)) return false;
  if (operator === 'greater_than_or_equal' || operator === 'less_than_or_equal') {
    return valueType === 'number' && typeof value === 'number';
  }
  if (operator === 'contains') return valueType === 'string' && typeof value === 'string';
  if (operator === 'includes') return valueType === 'string_list' && typeof value === 'string';
  if (valueType === 'string') return typeof value === 'string';
  if (valueType === 'number') return typeof value === 'number';
  if (valueType === 'boolean') return typeof value === 'boolean';
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validateCondition(value: unknown, soft: boolean): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, soft
    ? ['key', 'operator', 'value', 'unit', 'minimumEvidenceState', 'maxAgeMs', 'weight']
    : ['key', 'operator', 'value', 'unit', 'minimumEvidenceState', 'maxAgeMs'])) return false;
  const key = value['key'];
  const operator = value['operator'];
  if (typeof key !== 'string') return false;
  const definition = getNodeCapabilityKeyDefinition(key);
  if (!definition || typeof operator !== 'string'
    || !(NODE_CAPABILITY_REQUIREMENT_OPERATORS as readonly string[]).includes(operator)
    || value['unit'] !== definition.unit || !isMinimumEvidenceState(value['minimumEvidenceState'])) return false;
  if (!conditionValueMatches(value['value'], operator as NodeCapabilityRequirementOperator, definition.valueType)) return false;

  const maxAge = value['maxAgeMs'];
  const classMaximum = definition.temporalClass === 'dynamic'
    ? MAX_DYNAMIC_CAPABILITY_TTL_MS : MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS;
  if (maxAge !== undefined && (typeof maxAge !== 'number' || !Number.isSafeInteger(maxAge)
    || maxAge < 1_000 || maxAge > classMaximum)) return false;
  if (soft && (typeof value['weight'] !== 'number' || !Number.isSafeInteger(value['weight'])
    || value['weight'] < 1 || value['weight'] > 100)) return false;
  return true;
}

/** Hard requirements gate eligibility; soft preferences are advisory ranking inputs only. */
export function validateNodeCapabilityRequirementSetV1(value: unknown): value is NodeCapabilityRequirementSetV1 {
  if (!isRecord(value) || !hasOnlyKeys(value, ['schemaVersion', 'hardRequirements', 'softPreferences'])
    || value['schemaVersion'] !== NODE_CAPABILITY_REQUIREMENT_SCHEMA_VERSION
    || !Array.isArray(value['hardRequirements']) || !Array.isArray(value['softPreferences'])
    || value['hardRequirements'].length > MAX_NODE_CAPABILITY_HARD_REQUIREMENTS
    || value['softPreferences'].length > MAX_NODE_CAPABILITY_SOFT_PREFERENCES) return false;
  return value['hardRequirements'].every((item) => validateCondition(item, false))
    && value['softPreferences'].every((item) => validateCondition(item, true));
}

export type NodeCapabilityRequirementEvaluationState = 'satisfied' | 'unsatisfied' | 'unknown';

/**
 * Merge inherited and child capability requirements without allowing a child to
 * replace or weaken any parent condition. Both sets are validated independently;
 * the combined bounded set is validated again before it is returned.
 */
export function mergeNodeCapabilityRequirementSetsV1(
  parentValue: unknown,
  childValue: unknown,
): NodeCapabilityRequirementSetV1 | undefined {
  if (parentValue === undefined && childValue === undefined) return undefined;
  const empty: NodeCapabilityRequirementSetV1 = { schemaVersion: 1, hardRequirements: [], softPreferences: [] };
  if (parentValue !== undefined && !validateNodeCapabilityRequirementSetV1(parentValue)) {
    throw new TypeError('Parent capability requirements are invalid');
  }
  if (childValue !== undefined && !validateNodeCapabilityRequirementSetV1(childValue)) {
    throw new TypeError('Child capability requirements are invalid');
  }
  const parent = parentValue === undefined ? empty : parentValue;
  const child = childValue === undefined ? empty : childValue;
  const merged: NodeCapabilityRequirementSetV1 = {
    schemaVersion: NODE_CAPABILITY_REQUIREMENT_SCHEMA_VERSION,
    hardRequirements: [...parent.hardRequirements, ...child.hardRequirements],
    softPreferences: [...parent.softPreferences, ...child.softPreferences],
  };
  if (!validateNodeCapabilityRequirementSetV1(merged)) {
    throw new RangeError('Merged capability requirements exceed the supported limits');
  }
  return merged;
}

export interface NodeCapabilityHardRequirementResultV1 {
  index: number;
  key: string;
  state: NodeCapabilityRequirementEvaluationState;
  reasonCode?: string;
  evidenceState?: NodeCapabilityEvidenceState;
}

export interface NodeCapabilityHardRequirementEvaluationV1 {
  schemaVersion: 1;
  validationStatus: 'valid' | 'invalid';
  eligible: boolean;
  evaluatedAt: string;
  totalRequirements: number;
  satisfiedCount: number;
  unsatisfiedCount: number;
  unknownCount: number;
  requirements: NodeCapabilityHardRequirementResultV1[];
  reasonCode?: string;
}

const EVIDENCE_LEVEL: Record<NodeCapabilityMinimumEvidenceState, number> = {
  declared: 0,
  probed: 1,
  verified: 2,
};

function valuesEqual(left: NodeCapabilityValue, right: NodeCapabilityValue): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((item, index) => item === right[index]);
  }
  return Object.is(left, right);
}

function evaluateConditionValue(
  factValue: NodeCapabilityValue,
  condition: NodeCapabilityConditionV1,
): boolean {
  switch (condition.operator) {
    case 'exists': return true;
    case 'equals': return condition.value !== undefined && valuesEqual(factValue, condition.value);
    case 'not_equals': return condition.value !== undefined && !valuesEqual(factValue, condition.value);
    case 'greater_than_or_equal':
      return typeof factValue === 'number' && typeof condition.value === 'number' && factValue >= condition.value;
    case 'less_than_or_equal':
      return typeof factValue === 'number' && typeof condition.value === 'number' && factValue <= condition.value;
    case 'contains':
      return typeof factValue === 'string' && typeof condition.value === 'string' && factValue.includes(condition.value);
    case 'includes':
      return Array.isArray(factValue) && typeof condition.value === 'string' && factValue.includes(condition.value);
  }
}

function unknownRequirement(
  index: number,
  requirement: NodeCapabilityHardRequirementV1,
  reasonCode: string,
  evidenceState?: NodeCapabilityEvidenceState,
): NodeCapabilityHardRequirementResultV1 {
  return {
    index,
    key: requirement.key,
    state: 'unknown',
    reasonCode,
    ...(evidenceState ? { evidenceState } : {}),
  };
}

/**
 * Evaluates hard requirements only. Unknown, missing, stale, malformed or
 * insufficiently verified evidence is never treated as satisfied. Soft
 * preferences are deliberately ignored here and cannot change eligibility.
 */
export function evaluateNodeCapabilityHardRequirements(
  snapshotValue: unknown,
  requirementValue: unknown,
  now = Date.now(),
): NodeCapabilityHardRequirementEvaluationV1 {
  const evaluationTimeValid = Number.isFinite(now) && Math.abs(now) <= 8.64e15;
  const evaluatedAt = new Date(evaluationTimeValid ? now : Date.now()).toISOString();
  if (!validateNodeCapabilityRequirementSetV1(requirementValue) || !evaluationTimeValid) {
    return {
      schemaVersion: 1,
      validationStatus: 'invalid',
      eligible: false,
      evaluatedAt,
      totalRequirements: 0,
      satisfiedCount: 0,
      unsatisfiedCount: 0,
      unknownCount: 0,
      requirements: [],
      reasonCode: !evaluationTimeValid ? 'evaluation_time_invalid' : 'requirements_invalid',
    };
  }

  const requirements = requirementValue.hardRequirements;
  if (requirements.length === 0) {
    return {
      schemaVersion: 1,
      validationStatus: 'valid',
      eligible: true,
      evaluatedAt,
      totalRequirements: 0,
      satisfiedCount: 0,
      unsatisfiedCount: 0,
      unknownCount: 0,
      requirements: [],
    };
  }

  const snapshotValid = validateNodeCapabilitySnapshotV1(snapshotValue);
  const snapshotFresh = snapshotValid && isNodeCapabilitySnapshotFresh(snapshotValue, now);
  const results = requirements.map((requirement, index): NodeCapabilityHardRequirementResultV1 => {
    if (!snapshotValid) return unknownRequirement(index, requirement, 'snapshot_invalid');
    if (!snapshotFresh) return unknownRequirement(index, requirement, 'snapshot_stale');

    const fact = (snapshotValue as NodeCapabilitySnapshotV1).capabilities.find((item) => item.key === requirement.key);
    if (!fact) return unknownRequirement(index, requirement, 'capability_absent');
    const evidenceState = fact.evidence.state;
    if (evidenceState === 'unknown' || evidenceState === 'unsupported') {
      return unknownRequirement(index, requirement, fact.evidence.reasonCode ?? 'capability_unknown', evidenceState);
    }
    if (EVIDENCE_LEVEL[evidenceState] < EVIDENCE_LEVEL[requirement.minimumEvidenceState]) {
      return unknownRequirement(index, requirement, 'evidence_below_minimum', evidenceState);
    }
    if (now < Date.parse(fact.evidence.observedAt)) {
      return unknownRequirement(index, requirement, 'evidence_from_future', evidenceState);
    }
    if (!isNodeCapabilityFactFresh(snapshotValue, requirement.key, now)) {
      return unknownRequirement(index, requirement, 'evidence_stale', evidenceState);
    }
    const ageMs = now - Date.parse(fact.evidence.observedAt);
    if (requirement.maxAgeMs !== undefined && ageMs > requirement.maxAgeMs) {
      return unknownRequirement(index, requirement, 'evidence_too_old', evidenceState);
    }
    if (fact.unit !== requirement.unit || fact.value === undefined) {
      return unknownRequirement(index, requirement, 'capability_value_unavailable', evidenceState);
    }

    const satisfied = evaluateConditionValue(fact.value, requirement);
    return {
      index,
      key: requirement.key,
      state: satisfied ? 'satisfied' : 'unsatisfied',
      ...(!satisfied ? { reasonCode: 'condition_not_met' } : {}),
      evidenceState,
    };
  });

  const satisfiedCount = results.filter((item) => item.state === 'satisfied').length;
  const unsatisfiedCount = results.filter((item) => item.state === 'unsatisfied').length;
  const unknownCount = results.filter((item) => item.state === 'unknown').length;
  return {
    schemaVersion: 1,
    validationStatus: 'valid',
    eligible: satisfiedCount === requirements.length,
    evaluatedAt,
    totalRequirements: requirements.length,
    satisfiedCount,
    unsatisfiedCount,
    unknownCount,
    requirements: results,
  };
}

export type NodeCapabilitySoftPreferenceState = 'matched' | 'not_matched' | 'unknown';

export interface NodeCapabilitySoftPreferenceResultV1 {
  index: number;
  key: string;
  weight: number;
  state: NodeCapabilitySoftPreferenceState;
  reasonCode?: string;
  evidenceState?: NodeCapabilityEvidenceState;
}

export interface NodeCapabilitySoftPreferenceEvaluationV1 {
  schemaVersion: 1;
  validationStatus: 'valid' | 'invalid';
  evaluatedAt: string;
  totalWeight: number;
  matchedWeight: number;
  scorePercent: number;
  preferences: NodeCapabilitySoftPreferenceResultV1[];
  reasonCode?: string;
}

/**
 * Scores soft preferences for ranking only. Unknown, absent or stale facts earn
 * no score and remain explainable; this result must never be used for eligibility.
 */
export function evaluateNodeCapabilitySoftPreferences(
  snapshotValue: unknown,
  requirementValue: unknown,
  now = Date.now(),
): NodeCapabilitySoftPreferenceEvaluationV1 {
  const evaluationTimeValid = Number.isFinite(now) && Math.abs(now) <= 8.64e15;
  const evaluatedAt = new Date(evaluationTimeValid ? now : Date.now()).toISOString();
  if (!validateNodeCapabilityRequirementSetV1(requirementValue) || !evaluationTimeValid) {
    return {
      schemaVersion: 1,
      validationStatus: 'invalid',
      evaluatedAt,
      totalWeight: 0,
      matchedWeight: 0,
      scorePercent: 0,
      preferences: [],
      reasonCode: !evaluationTimeValid ? 'evaluation_time_invalid' : 'requirements_invalid',
    };
  }

  const preferences = requirementValue.softPreferences;
  const totalWeight = preferences.reduce((sum, item) => sum + item.weight, 0);
  if (preferences.length === 0) {
    return { schemaVersion: 1, validationStatus: 'valid', evaluatedAt, totalWeight: 0, matchedWeight: 0, scorePercent: 0, preferences: [] };
  }

  const snapshotValid = validateNodeCapabilitySnapshotV1(snapshotValue);
  const snapshotFresh = snapshotValid && isNodeCapabilitySnapshotFresh(snapshotValue, now);
  const results = preferences.map((preference, index): NodeCapabilitySoftPreferenceResultV1 => {
    const unknown = (reasonCode: string, evidenceState?: NodeCapabilityEvidenceState): NodeCapabilitySoftPreferenceResultV1 => ({
      index, key: preference.key, weight: preference.weight, state: 'unknown', reasonCode,
      ...(evidenceState ? { evidenceState } : {}),
    });
    if (!snapshotValid) return unknown('snapshot_invalid');
    if (!snapshotFresh) return unknown('snapshot_stale');
    const fact = (snapshotValue as NodeCapabilitySnapshotV1).capabilities.find((item) => item.key === preference.key);
    if (!fact) return unknown('capability_absent');
    const evidenceState = fact.evidence.state;
    if (evidenceState === 'unknown' || evidenceState === 'unsupported') {
      return unknown(fact.evidence.reasonCode ?? 'capability_unknown', evidenceState);
    }
    if (EVIDENCE_LEVEL[evidenceState] < EVIDENCE_LEVEL[preference.minimumEvidenceState]) {
      return unknown('evidence_below_minimum', evidenceState);
    }
    if (now < Date.parse(fact.evidence.observedAt)) return unknown('evidence_from_future', evidenceState);
    if (!isNodeCapabilityFactFresh(snapshotValue, preference.key, now)) return unknown('evidence_stale', evidenceState);
    const ageMs = now - Date.parse(fact.evidence.observedAt);
    if (preference.maxAgeMs !== undefined && ageMs > preference.maxAgeMs) return unknown('evidence_too_old', evidenceState);
    if (fact.unit !== preference.unit || fact.value === undefined) return unknown('capability_value_unavailable', evidenceState);
    const matched = evaluateConditionValue(fact.value, preference);
    return {
      index, key: preference.key, weight: preference.weight,
      state: matched ? 'matched' : 'not_matched',
      ...(!matched ? { reasonCode: 'condition_not_met' } : {}),
      evidenceState,
    };
  });
  const matchedWeight = results.reduce((sum, item) => sum + (item.state === 'matched' ? item.weight : 0), 0);
  const scorePercent = totalWeight === 0 ? 0 : Math.round((matchedWeight / totalWeight) * 10_000) / 100;
  return { schemaVersion: 1, validationStatus: 'valid', evaluatedAt, totalWeight, matchedWeight, scorePercent, preferences: results };
}
