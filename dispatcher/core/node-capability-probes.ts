/** Fixed, bounded, read-only capability probes. Callers cannot supply commands or shell fragments. */
import { execFile } from 'node:child_process';
import {
  getNodeCapabilityKeyDefinition,
  isNodeCapabilityValueSafe,
  validateNodeCapabilitySnapshotV1,
  MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
  type NodeCapabilityFactV1,
  type NodeCapabilitySnapshotV1,
  type NodeCapabilityValue,
} from './node-capabilities.js';

export const NODE_CAPABILITY_PROBE_IDS = [
  'python_runtime', 'git_version', 'nvidia_devices', 'cuda_toolkit', 'opencl_platforms', 'sycl_devices',
] as const;
export type NodeCapabilityProbeId = (typeof NODE_CAPABILITY_PROBE_IDS)[number];
export const MAX_NODE_CAPABILITY_PROBES = 6;
export const NODE_CAPABILITY_PROBE_TIMEOUT_MS = 1_000;
export const NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES = 4_096;
export const NODE_CAPABILITY_PROBE_CONCURRENCY = 2;
export const MAX_NODE_CAPABILITY_PROBE_GPU_DEVICES = 8;

interface FixedProbeDefinition {
  readonly id: NodeCapabilityProbeId;
  readonly command: string;
  readonly args: readonly string[];
}

/** This list is the complete command allowlist. Never accept a command from a request or config. */
const FIXED_PROBES: readonly FixedProbeDefinition[] = Object.freeze([
  Object.freeze({ id: 'python_runtime', command: 'python3', args: Object.freeze(['--version']) }),
  Object.freeze({ id: 'git_version', command: 'git', args: Object.freeze(['--version']) }),
  Object.freeze({ id: 'nvidia_devices', command: 'nvidia-smi', args: Object.freeze(['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']) }),
  Object.freeze({ id: 'cuda_toolkit', command: 'nvcc', args: Object.freeze(['--version']) }),
  Object.freeze({ id: 'opencl_platforms', command: 'clinfo', args: Object.freeze(['-l']) }),
  Object.freeze({ id: 'sycl_devices', command: 'sycl-ls', args: Object.freeze([]) }),
]);

export interface FixedProbeExecutionOptions {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly shell: false;
}

export interface FixedProbeExecutionResult {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode: number | null;
  /** A machine code only. Error messages are deliberately never retained. */
  readonly errorCode?: string;
}

/** Optional executor injection is intended only for trusted in-process tests. */
export type NodeCapabilityProbeCommandExecutor = (
  command: string,
  args: readonly string[],
  options: FixedProbeExecutionOptions,
) => Promise<FixedProbeExecutionResult>;

export interface NodeCapabilityProbeRunOptions {
  readonly probeIds?: readonly NodeCapabilityProbeId[];
  readonly collectedAt?: string;
}

export interface NodeCapabilityProbeRunV1 {
  schemaVersion: 1;
  startedAt: string;
  completedAt: string;
  attemptedProbeIds: NodeCapabilityProbeId[];
  failedProbeIds: NodeCapabilityProbeId[];
  timedOutProbeIds: NodeCapabilityProbeId[];
  facts: NodeCapabilityFactV1[];
}

const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const SAFE_GPU_NAME = /^[A-Za-z0-9][A-Za-z0-9 .()_+-]{0,95}$/;
const MAX_GPU_MEMORY_MIB = 2_000_000;

function executeFixedProbe(
  command: string,
  args: readonly string[],
  options: FixedProbeExecutionOptions,
): Promise<FixedProbeExecutionResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: options.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxOutputBytes,
      env: {
        PATH: '/usr/local/cuda/bin:/opt/intel/oneapi/bin:/usr/local/bin:/usr/bin:/bin',
        LANG: 'C',
        LC_ALL: 'C',
      },
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      resolve({
        stdout: '',
        stderr: '',
        exitCode: typeof code === 'number' ? code : null,
        ...(typeof code === 'string' ? { errorCode: code } : {}),
      });
    });
  });
}

function boundedReason(errorCode: string | undefined, exitCode: number | null): string {
  if (errorCode === 'ENOENT') return 'probe_not_installed';
  if (errorCode === 'ETIMEDOUT') return 'probe_timeout';
  if (errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'probe_output_limit';
  if (exitCode !== 0) return 'probe_exit_nonzero';
  return 'probe_failed';
}

function createFact(
  key: string,
  value: NodeCapabilityValue | undefined,
  state: 'probed' | 'unknown',
  reasonCode: string | undefined,
  observedAt: string,
): NodeCapabilityFactV1 | null {
  const definition = getNodeCapabilityKeyDefinition(key);
  if (!definition) return null;

  let normalizedValue = value;
  let normalizedState = state;
  let normalizedReason = reasonCode;
  if (normalizedValue !== undefined && !isNodeCapabilityValueSafe(normalizedValue)) {
    normalizedValue = undefined;
    normalizedState = 'unknown';
    normalizedReason = 'probe_value_rejected';
  }
  if (normalizedValue !== undefined) {
    const matches = definition.valueType === 'string' ? typeof normalizedValue === 'string'
      : definition.valueType === 'number' ? typeof normalizedValue === 'number'
      : definition.valueType === 'boolean' ? typeof normalizedValue === 'boolean'
      : Array.isArray(normalizedValue) && normalizedValue.every((item) => typeof item === 'string');
    if (!matches) {
      normalizedValue = undefined;
      normalizedState = 'unknown';
      normalizedReason = 'probe_value_type_mismatch';
    }
  }
  if (normalizedState === 'unknown') {
    normalizedValue = undefined;
    normalizedReason = normalizedReason && /^[a-z][a-z0-9_]{0,63}$/.test(normalizedReason)
      ? normalizedReason : 'probe_unknown';
  }

  return {
    key,
    temporalClass: definition.temporalClass,
    unit: definition.unit,
    ...(normalizedValue !== undefined ? { value: normalizedValue } : {}),
    evidence: {
      state: normalizedState,
      source: 'node_probe',
      observedAt,
      expiresAt: new Date(Date.parse(observedAt) + MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS).toISOString(),
      ...(normalizedReason ? { reasonCode: normalizedReason } : {}),
    },
  };
}

function parseNvidia(stdout: string, observedAt: string): NodeCapabilityFactV1[] | null {
  const trimmed = stdout.trim();
  if (/^no devices were found\.?$/i.test(trimmed)) {
    return [createFact('gpu.vendor.nvidia.supported', false, 'probed', undefined, observedAt)!];
  }
  if (!trimmed) return null;

  const lines = trimmed.split(/\r?\n/);
  if (lines.length > MAX_NODE_CAPABILITY_PROBE_GPU_DEVICES) return null;
  const facts: NodeCapabilityFactV1[] = [];
  for (const [index, line] of lines.entries()) {
    const [rawName, rawMemory, ...extra] = line.split(',').map((part) => part.trim());
    if (extra.length || !rawName || !SAFE_GPU_NAME.test(rawName) || !rawMemory || !/^\d+(?:\.\d+)?$/.test(rawMemory)) return null;
    const memoryMiB = Number(rawMemory);
    if (!Number.isFinite(memoryMiB) || memoryMiB <= 0 || memoryMiB > MAX_GPU_MEMORY_MIB) return null;
    const deviceId = `nvidia${index}`;
    facts.push(createFact(`gpu.device.${deviceId}.vendor`, 'nvidia', 'probed', undefined, observedAt)!);
    facts.push(createFact(`gpu.device.${deviceId}.name`, rawName, 'probed', undefined, observedAt)!);
    facts.push(createFact(`gpu.device.${deviceId}.memory_total_bytes`, Math.round(memoryMiB * 1024 * 1024), 'probed', undefined, observedAt)!);
  }
  facts.push(createFact('gpu.vendor.nvidia.supported', true, 'probed', undefined, observedAt)!);
  facts.push(createFact('gpu.present', true, 'probed', undefined, observedAt)!);
  return facts;
}

function parseSuccessfulProbe(
  id: NodeCapabilityProbeId,
  output: string,
  observedAt: string,
): NodeCapabilityFactV1[] | null {
  if (id === 'python_runtime') {
    const match = output.match(/^\s*Python\s+(\d+\.\d+\.\d+(?:[A-Za-z0-9.+-]*))\s*$/im);
    return match && SEMVER.test(match[1]!)
      ? [createFact('runtime.python.version', match[1]!, 'probed', undefined, observedAt)!] : null;
  }
  if (id === 'git_version') {
    const match = output.match(/^\s*git version\s+(\d+\.\d+\.\d+(?:[A-Za-z0-9.+-]*))\s*$/im);
    return match && SEMVER.test(match[1]!)
      ? [createFact('tool.git.version', match[1]!, 'probed', undefined, observedAt)!] : null;
  }
  if (id === 'nvidia_devices') return parseNvidia(output, observedAt);
  if (id === 'cuda_toolkit') {
    const match = output.match(/release\s+(\d+\.\d+(?:\.\d+)?)/i);
    return match ? [
      createFact('accelerator.api.cuda.available', true, 'probed', undefined, observedAt)!,
      createFact('accelerator.api.cuda.version', match[1]!, 'probed', undefined, observedAt)!,
    ] : null;
  }
  if (id === 'opencl_platforms') {
    const zeroPlatforms = output.match(/number of platforms\s*:\s*0/i);
    const foundPlatform = /platform\s*#\s*\d+/i.test(output);
    if (zeroPlatforms) return [createFact('accelerator.api.opencl.available', false, 'probed', undefined, observedAt)!];
    return foundPlatform ? [createFact('accelerator.api.opencl.available', true, 'probed', undefined, observedAt)!] : null;
  }
  if (id === 'sycl_devices') {
    const noDevices = /no (?:sycl )?devices? (?:found|available)/i.test(output);
    const foundDevice = /\[(?:opencl|level_zero|cuda|hip|host):[^\]]+\]/i.test(output);
    if (noDevices) return [createFact('accelerator.api.sycl.available', false, 'probed', undefined, observedAt)!];
    return foundDevice ? [createFact('accelerator.api.sycl.available', true, 'probed', undefined, observedAt)!] : null;
  }
  return null;
}

function unknownFactForProbe(id: NodeCapabilityProbeId, reasonCode: string, observedAt: string): NodeCapabilityFactV1[] {
  const keys: Record<NodeCapabilityProbeId, string> = {
    python_runtime: 'runtime.python.version',
    git_version: 'tool.git.version',
    nvidia_devices: 'gpu.vendor.nvidia.supported',
    cuda_toolkit: 'accelerator.api.cuda.available',
    opencl_platforms: 'accelerator.api.opencl.available',
    sycl_devices: 'accelerator.api.sycl.available',
  };
  return [createFact(keys[id], undefined, 'unknown', reasonCode, observedAt)!];
}

/** Executes only fixed commands. At most two child processes run concurrently. */
export async function runNodeCapabilityProbes(
  options: NodeCapabilityProbeRunOptions = {},
  commandExecutor: NodeCapabilityProbeCommandExecutor = executeFixedProbe,
): Promise<NodeCapabilityProbeRunV1> {
  const startedAt = options.collectedAt ?? new Date().toISOString();
  if (typeof startedAt !== 'string' || !UTC_ISO.test(startedAt) || !Number.isFinite(Date.parse(startedAt))
    || Date.parse(startedAt) > Date.now() + 1_000) throw new RangeError('Invalid node capability probe timestamp');

  const selected = options.probeIds ?? NODE_CAPABILITY_PROBE_IDS;
  if (!Array.isArray(selected) || selected.length > MAX_NODE_CAPABILITY_PROBES
    || new Set(selected).size !== selected.length
    || selected.some((id) => !(NODE_CAPABILITY_PROBE_IDS as readonly string[]).includes(id))) {
    throw new RangeError('Invalid or unbounded node capability probe selection');
  }

  const factMap = new Map<string, NodeCapabilityFactV1>();
  const addFact = (fact: NodeCapabilityFactV1 | null): void => { if (fact) factMap.set(fact.key, fact); };
  addFact(createFact('runtime.node.version', process.versions.node, 'probed', undefined, startedAt));

  const failedProbeIds: NodeCapabilityProbeId[] = [];
  const timedOutProbeIds: NodeCapabilityProbeId[] = [];
  const definitions = selected.map((id) => FIXED_PROBES.find((probe) => probe.id === id)!);
  for (let offset = 0; offset < definitions.length; offset += NODE_CAPABILITY_PROBE_CONCURRENCY) {
    const batch = definitions.slice(offset, offset + NODE_CAPABILITY_PROBE_CONCURRENCY);
    const results = await Promise.all(batch.map(async (definition) => {
      try {
        const execution = await commandExecutor(definition.command, definition.args, {
          timeoutMs: NODE_CAPABILITY_PROBE_TIMEOUT_MS,
          maxOutputBytes: NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES,
          shell: false,
        });
        const stdout = typeof execution.stdout === 'string' ? execution.stdout : '';
        const stderr = typeof execution.stderr === 'string' ? execution.stderr : '';
        if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8') > NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES) {
          return { id: definition.id, reasonCode: 'probe_output_limit', timedOut: false, facts: null };
        }
        if (execution.errorCode || execution.exitCode !== 0) {
          const reasonCode = boundedReason(execution.errorCode, execution.exitCode);
          return { id: definition.id, reasonCode, timedOut: reasonCode === 'probe_timeout', facts: null };
        }
        const parsed = parseSuccessfulProbe(definition.id, `${stdout}\n${stderr}`, startedAt);
        return { id: definition.id, reasonCode: parsed ? undefined : 'probe_output_unrecognized', timedOut: false, facts: parsed };
      } catch {
        return { id: definition.id, reasonCode: 'probe_failed', timedOut: false, facts: null };
      }
    }));

    for (const result of results) {
      if (result.facts) for (const fact of result.facts) addFact(fact);
      else {
        failedProbeIds.push(result.id);
        if (result.timedOut) timedOutProbeIds.push(result.id);
        for (const fact of unknownFactForProbe(result.id, result.reasonCode ?? 'probe_failed', startedAt)) addFact(fact);
      }
    }
  }

  const result: NodeCapabilityProbeRunV1 = {
    schemaVersion: 1,
    startedAt,
    completedAt: new Date().toISOString(),
    attemptedProbeIds: [...selected],
    failedProbeIds,
    timedOutProbeIds,
    facts: [...factMap.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };

  const validationSnapshot: NodeCapabilitySnapshotV1 = {
    schemaVersion: 1,
    node: { id: 'probe_runner', trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.0.0', probeVersion: '1.0.0' },
    collectedAt: startedAt,
    expiresAt: new Date(Date.parse(startedAt) + MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS).toISOString(),
    freshnessTtlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
    capabilities: result.facts,
  };
  if (!validateNodeCapabilitySnapshotV1(validationSnapshot)) throw new Error('Normalized capability probe facts failed schema validation');
  return result;
}
