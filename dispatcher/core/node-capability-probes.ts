/** Fixed, bounded, read-only capability probes. Callers cannot supply commands or shell fragments. */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CustomToolRegistry } from './custom-tools.js';
import {
  getNodeCapabilityKeyDefinition,
  isNodeCapabilityValueSafe,
  validateNodeCapabilitySnapshotV1,
  MAX_DYNAMIC_CAPABILITY_TTL_MS,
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

function buildFixedProbeEnv(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    const winDir = process.env['WINDIR'] ?? process.env['SystemRoot'] ?? 'C:\\Windows';
    return {
      PATH: process.env['PATH'] ?? `${winDir}\\System32;${winDir}`,
      SystemRoot: process.env['SystemRoot'] ?? winDir,
      WINDIR: winDir,
      PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD',
      ComSpec: process.env['ComSpec'] ?? `${winDir}\\System32\\cmd.exe`,
    };
  }
  return {
    PATH: '/usr/local/cuda/bin:/opt/intel/oneapi/bin:/usr/local/bin:/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
  };
}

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
      env: buildFixedProbeEnv(),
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
    const match = output.match(/^\s*git version\s+(\d+\.\d+\.\d+)(?:[A-Za-z0-9.+-]*)(?:\s*\([^)]*\))?\s*$/im);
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
        let execution = await commandExecutor(definition.command, definition.args, {
          timeoutMs: NODE_CAPABILITY_PROBE_TIMEOUT_MS,
          maxOutputBytes: NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES,
          shell: false,
        });
        // On Windows, `python3` is frequently missing or a 0-byte WindowsApps Store stub,
        // while the real Python 3 runtime is installed as `python.exe`.
        if (
          process.platform === 'win32' &&
          definition.id === 'python_runtime' &&
          (execution.errorCode || execution.exitCode !== 0 || !parseSuccessfulProbe('python_runtime', `${execution.stdout}\n${execution.stderr ?? ''}`, startedAt))
        ) {
          const pyFallback = await commandExecutor('python', definition.args, {
            timeoutMs: NODE_CAPABILITY_PROBE_TIMEOUT_MS,
            maxOutputBytes: NODE_CAPABILITY_PROBE_MAX_OUTPUT_BYTES,
            shell: false,
          });
          if (!pyFallback.errorCode && pyFallback.exitCode === 0) {
            const parsedFallback = parseSuccessfulProbe('python_runtime', `${pyFallback.stdout}\n${pyFallback.stderr ?? ''}`, startedAt);
            const pyVer = parsedFallback?.[0]?.value;
            if (typeof pyVer === 'string' && pyVer.startsWith('3.')) {
              execution = pyFallback;
            }
          }
        }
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


export const DEFAULT_RUNTIME_BINARY_ALLOWLIST = [
  'ffmpeg', 'ffprobe', 'soffice', 'pdftoppm', 'uv', 'node', 'python3', 'git',
] as const;

export interface LocalRuntimeDependencyProbeOptions {
  readonly customToolsDir?: string;
  readonly envsDir?: string;
  readonly collectedAt?: string;
  readonly allowlistedBinaries?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly pathEnv?: string;
  readonly pathextEnv?: string;
  readonly windir?: string;
}

const DEFAULT_WINDOWS_PATHEXT = ['.exe', '.cmd', '.bat', '.com'] as const;

export function resolveWindowsPathExts(pathextEnv?: string): string[] {
  const raw = (pathextEnv ?? process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.startsWith('.') && item.length > 1);
  const merged = new Set<string>([...raw, ...DEFAULT_WINDOWS_PATHEXT]);
  return [...merged];
}

/**
 * Detects 0-byte Microsoft Store App Execution Alias stubs under
 * `%LOCALAPPDATA%\Microsoft\WindowsApps\` (most commonly `python.exe` and
 * `python3.exe`) which fail or open the Microsoft Store instead of running a real tool.
 */
export function isWindowsAppsStub(
  filePath: string,
  stat?: Pick<fs.Stats, 'size' | 'isSymbolicLink'> | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  const normalized = filePath.replace(/\//g, '\\').toLowerCase();
  if (!normalized.includes('\\microsoft\\windowsapps\\')) return false;
  if (!stat) return true;
  if (stat.size === 0) return true;
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) return true;
  return false;
}

export interface BinaryProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly pathext?: string;
}

function isRealExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform === 'win32') {
      fs.accessSync(candidate, fs.constants.F_OK);
      const lstat = fs.lstatSync(candidate);
      if (isWindowsAppsStub(candidate, lstat, 'win32')) return false;
      const stat = lstat.isSymbolicLink() ? fs.statSync(candidate) : lstat;
      if (isWindowsAppsStub(candidate, stat, 'win32')) return false;
      return stat.isFile() && stat.size > 0;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    const stat = fs.statSync(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function binaryExistsInPath(
  binaryName: string,
  pathDirs: readonly string[],
  options: BinaryProbeOptions = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const exts = platform === 'win32' ? resolveWindowsPathExts(options.pathext) : [];
  const lowerBin = binaryName.toLowerCase();
  const hasKnownWinExt = platform === 'win32' && exts.some((ext) => lowerBin.endsWith(ext));

  for (const rawDir of pathDirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (platform === 'win32') {
      const names = hasKnownWinExt
        ? [binaryName]
        : [
            ...exts.map((ext) => `${binaryName}${ext}`),
            ...exts.map((ext) => `${binaryName}${ext.toUpperCase()}`),
            binaryName,
          ];
      const seen = new Set<string>();
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        const candidate = path.join(dir, name);
        if (isRealExecutableFile(candidate, 'win32')) return true;
      }
    } else {
      const candidate = path.join(dir, binaryName);
      if (isRealExecutableFile(candidate, platform)) return true;
    }
  }
  return false;
}

export function detectCjkFontAvailable(options: {
  readonly platform?: NodeJS.Platform;
  readonly windir?: string;
  readonly existsSync?: (candidate: string) => boolean;
} = {}): boolean {
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? fs.existsSync;

  const candidates = platform === 'win32'
    ? (() => {
        const winDir = options.windir ?? process.env['WINDIR'] ?? process.env['SystemRoot'] ?? 'C:\\Windows';
        const fontsDir = path.win32.join(winDir, 'Fonts');
        return [
          'msyh.ttc',
          'msyhbd.ttc',
          'simsun.ttc',
          'simhei.ttf',
          'Deng.ttf',
          'Dengb.ttf',
          'malgun.ttf',
          'meiryo.ttc',
          'yugothm.ttc',
          'msgothic.ttc',
        ].map((font) => path.win32.join(fontsDir, font));
      })()
    : [
        '/usr/share/fonts/opentype/noto',
        '/usr/share/fonts/truetype/wqy',
        '/usr/share/fonts/noto-cjk',
        '/System/Library/Fonts/STHeiti Medium.ttc',
        '/System/Library/Fonts/STHeiti Light.ttc',
        '/System/Library/Fonts/PingFang.ttc',
        '/System/Library/Fonts/Supplemental/Songti.ttc',
      ];
  for (const fp of candidates) {
    try {
      if (exists(fp)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * Fast, bounded, zero-shell local probe for P21 workflow runtime dependencies:
 * - Allowlisted binaries (`binary.<name>.available`)
 * - Registered custom tools (`tool.custom.<name>.available` + `sha256`, capped at 64)
 * - Persistent Python virtual environments (`runtime.python_env.<envId>.ready`, capped at 32)
 * - CJK font availability (`font.cjk.available`)
 * - Internet egress policy (`network.egress.internet`)
 */
export function probeLocalRuntimeDependencies(
  options: LocalRuntimeDependencyProbeOptions = {},
): NodeCapabilityFactV1[] {
  const observedAt = options.collectedAt ?? new Date().toISOString();
  const baseMs = Date.parse(observedAt);
  const staticExpiresAt = new Date(baseMs + MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS).toISOString();
  const dynamicExpiresAt = new Date(baseMs + MAX_DYNAMIC_CAPABILITY_TTL_MS).toISOString();
  const facts: NodeCapabilityFactV1[] = [];
  const platform = options.platform ?? process.platform;
  const pathDelimiter = platform === 'win32' ? ';' : ':';

  const envPath = options.pathEnv ?? process.env['PATH'] ?? '';
  const pathDirs = platform === 'win32'
    ? [
        ...envPath.split(pathDelimiter),
        path.win32.join(options.windir ?? process.env['WINDIR'] ?? 'C:\\Windows', 'System32'),
      ]
    : [
        ...envPath.split(pathDelimiter),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        path.join(os.homedir(), '.local', 'bin'),
      ];

  // 1. Allowlisted binaries
  const binaries = (options.allowlistedBinaries ?? DEFAULT_RUNTIME_BINARY_ALLOWLIST).slice(0, 32);
  for (const rawBin of binaries) {
    const bin = rawBin.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(bin)) continue;
    const available = binaryExistsInPath(rawBin, pathDirs, {
      platform,
      pathext: options.pathextEnv,
    });
    facts.push({
      key: `binary.${bin}.available`,
      temporalClass: 'static',
      unit: 'none',
      value: available,
      evidence: {
        state: 'probed',
        source: 'node_probe',
        observedAt,
        expiresAt: staticExpiresAt,
      },
    });
  }

  // 2. Registered custom tools (with SHA-256)
  try {
    const registry = new CustomToolRegistry(options.customToolsDir);
    const tools = registry.listTools().slice(0, 64);
    for (const tool of tools) {
      const slug = tool.name.toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) continue;
      facts.push({
        key: `tool.custom.${slug}.available`,
        temporalClass: 'dynamic',
        unit: 'none',
        value: true,
        evidence: {
          state: 'probed',
          source: 'tool_discovery',
          observedAt,
          expiresAt: dynamicExpiresAt,
        },
      });
      if (tool.script_path && fs.existsSync(tool.script_path)) {
        const code = fs.readFileSync(tool.script_path);
        const digest = crypto.createHash('sha256').update(code).digest('hex');
        facts.push({
          key: `tool.custom.${slug}.sha256`,
          temporalClass: 'dynamic',
          unit: 'none',
          value: digest,
          evidence: {
            state: 'probed',
            source: 'tool_discovery',
            observedAt,
            expiresAt: dynamicExpiresAt,
          },
        });
      }
    }
  } catch {
    // Non-fatal: custom tools directory may not exist yet
  }

  // 3. Persistent Python virtual environments (~/.kestreldock/envs/<envId>)
  const envsDir = path.resolve(
    options.envsDir ??
      process.env['KESTRELDOCK_ENVS_DIR'] ??
      path.join(os.homedir(), '.kestreldock', 'envs'),
  );
  try {
    if (fs.existsSync(envsDir)) {
      const entries = fs.readdirSync(envsDir, { withFileTypes: true }).slice(0, 32);
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const envId = ent.name.toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(envId)) continue;
        const pyUnix = path.join(envsDir, ent.name, 'bin', 'python');
        const pyWin = path.join(envsDir, ent.name, 'Scripts', 'python.exe');
        const ready = fs.existsSync(pyUnix) || fs.existsSync(pyWin);
        facts.push({
          key: `runtime.python_env.${envId}.ready`,
          temporalClass: 'dynamic',
          unit: 'none',
          value: ready,
          evidence: {
            state: 'probed',
            source: 'node_probe',
            observedAt,
            expiresAt: dynamicExpiresAt,
          },
        });
      }
    }
  } catch {
    // Non-fatal
  }

  // 4. CJK font availability
  facts.push({
    key: 'font.cjk.available',
    temporalClass: 'static',
    unit: 'none',
    value: detectCjkFontAvailable({ platform, windir: options.windir }),
    evidence: {
      state: 'probed',
      source: 'node_probe',
      observedAt,
      expiresAt: staticExpiresAt,
    },
  });

  // 5. Internet egress availability (respects explicit offline flags)
  const offline = process.env['KESTRELDOCK_OFFLINE'] === '1' || process.env['KESTRELDOCK_NO_EGRESS'] === '1';
  facts.push({
    key: 'network.egress.internet',
    temporalClass: 'dynamic',
    unit: 'none',
    value: !offline,
    evidence: {
      state: 'declared',
      source: 'configuration',
      observedAt,
      expiresAt: dynamicExpiresAt,
    },
  });

  return facts;
}
