/** Declarative, bounded language for hard node eligibility requirements and soft preferences. */
import {
  getNodeCapabilityKeyDefinition,
  isNodeCapabilityValueSafe,
  MAX_DYNAMIC_CAPABILITY_TTL_MS,
  MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
  type NodeCapabilityEvidenceState,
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
