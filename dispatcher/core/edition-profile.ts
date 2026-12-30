/**
 * Shared product-edition contracts.
 * Edition describes the shipped feature set; it is not an authorization grant.
 */
export const KDK_EDITION_SCHEMA_VERSION = 1 as const;
export type KdkEditionId = 'lite' | 'standard' | 'pro';
export type RuntimeDeploymentMode = 'full' | 'edge';

/**
 * Maps high-level CLI deployment modes (`full` Hub/Standalone vs `edge` lightweight worker node)
 * onto the runtime edition profile without splitting distribution packages.
 */
export function resolveRuntimeModeToEdition(rawMode: string | undefined): KdkEditionId | null {
  if (rawMode === undefined || rawMode.trim() === '') return null;
  const normalized = rawMode.trim().toLowerCase();
  if (normalized === 'edge' || normalized === 'lite') return 'lite';
  if (normalized === 'full' || normalized === 'pro') return 'pro';
  throw new Error(`Invalid --mode '${rawMode}': expected 'full' or 'edge'`);
}

export interface ProtocolVersionRange { min: number; max: number }

export interface EditionFeatureSet {
  federation: true;
  rolePolicy: true;
  deterministicTools: true;
  sandbox: true;
  modelBackends: boolean;
  singleStepRoleInference: boolean;
  autonomousAgents: boolean;
  workflowEngine: boolean;
  multiBackendRouting: boolean;
}

export interface EditionProfile {
  schemaVersion: typeof KDK_EDITION_SCHEMA_VERSION;
  edition: KdkEditionId;
  protocol: ProtocolVersionRange;
  features: EditionFeatureSet;
  defaultMcpGroups: readonly ('core' | 'workflow' | 'ops')[];
  optionalMcpGroups: readonly ('core' | 'workflow' | 'ops')[];
}

export const DEFAULT_FEDERATION_PROTOCOL_RANGE: ProtocolVersionRange = Object.freeze({ min: 1, max: 1 });

export function getRuntimeEditionProfile(): EditionProfile {
  const configured = process.env['KESTRELDOCK_EDITION']?.trim().toLowerCase();
  const edition: KdkEditionId = configured === 'lite' || configured === 'standard' || configured === 'pro'
    ? configured : 'pro';
  return DEFAULT_EDITION_PROFILES[edition];
}

const protocol = DEFAULT_FEDERATION_PROTOCOL_RANGE;

export const DEFAULT_EDITION_PROFILES: Readonly<Record<KdkEditionId, EditionProfile>> = Object.freeze({
  lite: Object.freeze({
    schemaVersion: KDK_EDITION_SCHEMA_VERSION, edition: 'lite', protocol,
    features: Object.freeze({
      federation: true, rolePolicy: true, deterministicTools: true, sandbox: true,
      modelBackends: false, singleStepRoleInference: false, autonomousAgents: false,
      workflowEngine: false, multiBackendRouting: false,
    }),
    defaultMcpGroups: Object.freeze(['core'] as const),
    optionalMcpGroups: Object.freeze([] as const),
  }),
  standard: Object.freeze({
    schemaVersion: KDK_EDITION_SCHEMA_VERSION, edition: 'standard', protocol,
    features: Object.freeze({
      federation: true, rolePolicy: true, deterministicTools: true, sandbox: true,
      modelBackends: true, singleStepRoleInference: true, autonomousAgents: false,
      workflowEngine: false, multiBackendRouting: false,
    }),
    defaultMcpGroups: Object.freeze(['core'] as const),
    optionalMcpGroups: Object.freeze([] as const),
  }),
  pro: Object.freeze({
    schemaVersion: KDK_EDITION_SCHEMA_VERSION, edition: 'pro', protocol,
    features: Object.freeze({
      federation: true, rolePolicy: true, deterministicTools: true, sandbox: true,
      modelBackends: true, singleStepRoleInference: true, autonomousAgents: true,
      workflowEngine: true, multiBackendRouting: true,
    }),
    defaultMcpGroups: Object.freeze(['core'] as const),
    optionalMcpGroups: Object.freeze(['workflow', 'ops'] as const),
  }),
});

export function getDefaultEditionProfile(edition: KdkEditionId): EditionProfile {
  return DEFAULT_EDITION_PROFILES[edition];
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const allowed = [...expected].sort();
  return actual.length === allowed.length && actual.every((key, index) => key === allowed[index]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isEditionProfile(value: unknown): value is EditionProfile {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, [
      'schemaVersion', 'edition', 'protocol', 'features', 'defaultMcpGroups', 'optionalMcpGroups',
    ])) return false;

  const profile = value as unknown as EditionProfile;
  if (profile.schemaVersion !== KDK_EDITION_SCHEMA_VERSION) return false;
  if (profile.edition !== 'lite' && profile.edition !== 'standard' && profile.edition !== 'pro') return false;

  if (!isPlainRecord(value['protocol'])
    || !hasExactKeys(value['protocol'], ['min', 'max'])) return false;
  const protocolValue = value['protocol'] as Record<string, unknown>;
  if (!Number.isInteger(protocolValue['min']) || !Number.isInteger(protocolValue['max'])
    || Number(protocolValue['min']) < 1
    || Number(protocolValue['max']) < Number(protocolValue['min'])) return false;

  if (!isPlainRecord(value['features'])
    || !hasExactKeys(value['features'], [
      'federation', 'rolePolicy', 'deterministicTools', 'sandbox', 'modelBackends',
      'singleStepRoleInference', 'autonomousAgents', 'workflowEngine', 'multiBackendRouting',
    ])) return false;
  const features = value['features'] as Record<string, unknown>;
  if (features['federation'] !== true
    || features['rolePolicy'] !== true
    || features['deterministicTools'] !== true
    || features['sandbox'] !== true
    || typeof features['modelBackends'] !== 'boolean'
    || typeof features['singleStepRoleInference'] !== 'boolean'
    || typeof features['autonomousAgents'] !== 'boolean'
    || typeof features['workflowEngine'] !== 'boolean'
    || typeof features['multiBackendRouting'] !== 'boolean') return false;

  if (!Array.isArray(value['defaultMcpGroups']) || !Array.isArray(value['optionalMcpGroups'])) return false;
  const defaults = value['defaultMcpGroups'] as unknown[];
  const optional = value['optionalMcpGroups'] as unknown[];
  if (![...defaults, ...optional].every((group) => group === 'core' || group === 'workflow' || group === 'ops')) {
    return false;
  }
  if (!defaults.includes('core')
    || new Set([...defaults, ...optional]).size !== defaults.length + optional.length) return false;

  if (profile.edition === 'lite') {
    return features['modelBackends'] === false
      && features['singleStepRoleInference'] === false
      && features['autonomousAgents'] === false
      && features['workflowEngine'] === false
      && features['multiBackendRouting'] === false
      && defaults.length === 1 && defaults[0] === 'core'
      && optional.length === 0;
  }
  if (profile.edition === 'standard') {
    return features['modelBackends'] === true
      && features['singleStepRoleInference'] === true
      && features['autonomousAgents'] === false
      && features['workflowEngine'] === false
      && features['multiBackendRouting'] === false
      && defaults.length === 1 && defaults[0] === 'core'
      && optional.length === 0;
  }
  return features['modelBackends'] === true
    && features['singleStepRoleInference'] === true
    && features['autonomousAgents'] === true
    && features['workflowEngine'] === true
    && features['multiBackendRouting'] === true
    && defaults.length === 1 && defaults[0] === 'core'
    && optional.length === 2 && optional.includes('workflow') && optional.includes('ops');
}

export function negotiateProtocolVersion(local: ProtocolVersionRange, remote: ProtocolVersionRange): number | null {
  if (!Number.isInteger(local.min) || !Number.isInteger(local.max)
    || !Number.isInteger(remote.min) || !Number.isInteger(remote.max)
    || local.min < 1 || remote.min < 1
    || local.max < local.min || remote.max < remote.min) return null;
  const highestCommon = Math.min(local.max, remote.max);
  const lowestCommon = Math.max(local.min, remote.min);
  return highestCommon >= lowestCommon ? highestCommon : null;
}

export interface ModuleFeatureOverrides {
  localModels?: boolean;
  autonomousAgents?: boolean;
  workflowEngine?: boolean;
  federation?: boolean;
}

export interface ResolvedRuntimeModules {
  edition: KdkEditionId;
  localModels: boolean;
  autonomousAgents: boolean;
  workflowEngine: boolean;
  federation: boolean;
}

/**
 * Resolves effective runtime modules from modular config toggles while remaining
 * compatible with explicit KESTRELDOCK_EDITION ("lite" | "standard" | "pro") caps.
 */
export function resolveRuntimeModules(
  modules: ModuleFeatureOverrides = {},
  explicitEdition?: KdkEditionId,
): ResolvedRuntimeModules {
  const envRaw = process.env['KESTRELDOCK_EDITION']?.trim().toLowerCase();
  const envEdition: KdkEditionId | undefined =
    envRaw === 'lite' || envRaw === 'standard' || envRaw === 'pro' ? envRaw : undefined;
  const edition: KdkEditionId = explicitEdition ?? envEdition ?? 'pro';
  const base = DEFAULT_EDITION_PROFILES[edition].features;
  return {
    edition,
    localModels: base.modelBackends && (modules.localModels ?? true),
    autonomousAgents: base.autonomousAgents && (modules.autonomousAgents ?? true),
    workflowEngine: base.workflowEngine && (modules.workflowEngine ?? true),
    federation: base.federation && (modules.federation ?? true),
  };
}
