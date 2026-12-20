import crypto from 'node:crypto';
import { redactSensitiveText } from '../core/secret-hygiene.js';
import {
  validateWorkflowDefinitionV1,
  type WorkflowDefinitionV1,
  type WorkflowValidationIssueV1,
  type WorkflowValidationResultV1,
} from './workflow-definition.js';

export const WORKFLOW_BUNDLE_MANIFEST_SCHEMA_VERSION = 1 as const;
export const MAX_WORKFLOW_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_WORKFLOW_BUNDLE_FILES = 128;

const SAFE_BUNDLE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SAFE_TOOL_NAME_RE = /^[a-z0-9_-]{1,64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const LOCAL_HOME_PATH_RE = /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+)/g;

export interface WorkflowBundledToolEntryV1 {
  name: string;
  runtime: 'bash' | 'python' | 'node';
  entry: string;
  description?: string;
  timeoutSeconds?: number;
  sha256: string;
}

export interface WorkflowPlatformRecipesV1 {
  linux_apt?: {
    packages: string[];
    requiresPrivilege?: boolean;
  };
  darwin_brew?: {
    formulae?: string[];
    casks?: string[];
    requiresPrivilege?: boolean;
  };
}

export interface WorkflowBundleIntegrityV1 {
  algorithm: 'sha256';
  workflowSha256: string;
  bundleDigest: string;
}

export interface WorkflowBundleManifestV1 {
  schemaVersion: typeof WORKFLOW_BUNDLE_MANIFEST_SCHEMA_VERSION;
  bundleId: string;
  workflowId: string;
  version: string;
  minKdkVersion?: string;
  workflowFile: string;
  bundledTools?: WorkflowBundledToolEntryV1[];
  platformRecipes?: WorkflowPlatformRecipesV1;
  pythonLockfile?: string;
  sanitizedForSharing?: boolean;
  integrity: WorkflowBundleIntegrityV1;
}

export interface WorkflowBundleFileEntryV1 {
  path: string;
  content: string;
  kind?: 'file' | 'symlink';
  sizeBytes?: number;
}

export interface WorkflowBundleArchiveV1 {
  manifest: WorkflowBundleManifestV1;
  files: WorkflowBundleFileEntryV1[];
}

export interface WorkflowBundleSanitizeOptionsV1 {
  /** Convert host-pinned allowedNodes / node_restricted to fleet_portable (default: true). */
  stripNodePins?: boolean;
  /** Replace /home/<user> and /Users/<user> absolute paths with $HOME (default: true). */
  stripLocalPaths?: boolean;
  /** Fail export if secret-hygiene detects credential-like values (default: true). */
  blockOnSecrets?: boolean;
}

export interface WorkflowBundleSanitizeReportV1 {
  ok: boolean;
  sanitizedDefinition: WorkflowDefinitionV1;
  sanitizedFiles: WorkflowBundleFileEntryV1[];
  strippedNodePins: boolean;
  strippedLocalPathCount: number;
  secretFindings: Array<{ location: string; snippet: string }>;
}

export interface WorkflowBundleValidationResultV1 {
  ok: boolean;
  issues: WorkflowValidationIssueV1[];
}

export interface WorkflowBundleInspectionResultV1 {
  ok: boolean;
  issues: WorkflowValidationIssueV1[];
  manifest?: WorkflowBundleManifestV1;
  workflowValidation?: WorkflowValidationResultV1;
  bundledTools: Array<{
    name: string;
    runtime: 'bash' | 'python' | 'node';
    entry: string;
    sha256: string;
    codePreview: string;
    sizeBytes: number;
  }>;
  networkEgressHosts: Array<{ host: string; port: number; required: boolean; reason: string }>;
  secretFindings: Array<{ location: string; snippet: string }>;
  totalBytes: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Strict archive relative-path safety check (blocks zip-slip, absolute paths, drive prefixes, NUL bytes). */
export function isSafeBundleRelativePath(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 256) return false;
  if (filePath.includes('\0') || filePath.includes('\\')) return false;
  if (filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) return false;
  const parts = filePath.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  return true;
}

/** Detects whether text contains secrets recognized by KestrelDock secret-hygiene. */
export function detectSecretsInText(text: string): string | null {
  if (!text) return null;
  const redacted = redactSensitiveText(text);
  if (redacted === text) return null;
  // Find first differing line for safe diagnostic preview (already redacted)
  const origLines = text.split('\n');
  const redLines = redacted.split('\n');
  for (let i = 0; i < redLines.length; i++) {
    if (origLines[i] !== redLines[i]) {
      return `line ${i + 1}: ${(redLines[i] ?? '').slice(0, 120)}`;
    }
  }
  return 'credential pattern detected';
}

export function validateWorkflowBundleManifestV1(value: unknown): WorkflowBundleValidationResultV1 {
  const issues: WorkflowValidationIssueV1[] = [];
  if (!isPlainObject(value)) {
    return {
      ok: false,
      issues: [{ code: 'invalid_manifest', path: 'manifest', message: 'Bundle manifest must be a JSON object.' }],
    };
  }
  const m = value as unknown as WorkflowBundleManifestV1;
  if (m.schemaVersion !== WORKFLOW_BUNDLE_MANIFEST_SCHEMA_VERSION) {
    issues.push({
      code: 'unsupported_bundle_schema_version',
      path: 'manifest.schemaVersion',
      message: `Expected bundle manifest schemaVersion ${WORKFLOW_BUNDLE_MANIFEST_SCHEMA_VERSION}.`,
    });
  }
  if (!isNonEmptyString(m.bundleId) || !SAFE_BUNDLE_ID_RE.test(m.bundleId)) {
    issues.push({
      code: 'invalid_bundle_id',
      path: 'manifest.bundleId',
      message: 'bundleId must match safe identifier pattern.',
    });
  }
  if (!isNonEmptyString(m.workflowId)) {
    issues.push({ code: 'missing_workflow_id', path: 'manifest.workflowId', message: 'workflowId is required.' });
  }
  if (!isNonEmptyString(m.version)) {
    issues.push({ code: 'missing_version', path: 'manifest.version', message: 'version is required.' });
  }
  if (!isNonEmptyString(m.workflowFile) || !isSafeBundleRelativePath(m.workflowFile)) {
    issues.push({
      code: 'unsafe_workflow_file_path',
      path: 'manifest.workflowFile',
      message: 'workflowFile must be a safe relative path.',
    });
  }
  if (m.pythonLockfile !== undefined && !isSafeBundleRelativePath(m.pythonLockfile)) {
    issues.push({
      code: 'unsafe_lockfile_path',
      path: 'manifest.pythonLockfile',
      message: 'pythonLockfile must be a safe relative path.',
    });
  }

  if (m.bundledTools !== undefined) {
    if (!Array.isArray(m.bundledTools)) {
      issues.push({ code: 'invalid_bundled_tools', path: 'manifest.bundledTools', message: 'bundledTools must be an array.' });
    } else {
      const seenTools = new Set<string>();
      m.bundledTools.forEach((tool, i) => {
        const tp = `manifest.bundledTools[${i}]`;
        if (!isPlainObject(tool)) {
          issues.push({ code: 'invalid_bundled_tool', path: tp, message: 'Bundled tool entry must be an object.' });
          return;
        }
        if (!isNonEmptyString(tool.name) || !SAFE_TOOL_NAME_RE.test(tool.name)) {
          issues.push({ code: 'invalid_bundled_tool_name', path: `${tp}.name`, message: 'Invalid bundled tool name.' });
        } else if (seenTools.has(tool.name)) {
          issues.push({ code: 'duplicate_bundled_tool', path: `${tp}.name`, message: `Duplicate bundled tool '${tool.name}'.` });
        } else {
          seenTools.add(tool.name);
        }
        if (!['bash', 'python', 'node'].includes(String(tool.runtime))) {
          issues.push({ code: 'invalid_bundled_tool_runtime', path: `${tp}.runtime`, message: 'runtime must be bash, python, or node.' });
        }
        if (!isNonEmptyString(tool.entry) || !isSafeBundleRelativePath(tool.entry)) {
          issues.push({ code: 'unsafe_bundled_tool_entry', path: `${tp}.entry`, message: 'Bundled tool entry must be a safe relative path.' });
        }
        if (!isNonEmptyString(tool.sha256) || !SHA256_HEX_RE.test(tool.sha256)) {
          issues.push({ code: 'invalid_bundled_tool_sha256', path: `${tp}.sha256`, message: 'Bundled tool sha256 must be a 64-char hex digest.' });
        }
      });
    }
  }

  if (!isPlainObject(m.integrity)) {
    issues.push({ code: 'missing_integrity', path: 'manifest.integrity', message: 'integrity block is required.' });
  } else {
    if (m.integrity.algorithm !== 'sha256') {
      issues.push({ code: 'unsupported_integrity_algorithm', path: 'manifest.integrity.algorithm', message: 'Only sha256 integrity is supported.' });
    }
    if (!isNonEmptyString(m.integrity.workflowSha256) || !SHA256_HEX_RE.test(m.integrity.workflowSha256)) {
      issues.push({ code: 'invalid_workflow_sha256', path: 'manifest.integrity.workflowSha256', message: 'workflowSha256 must be a 64-char hex digest.' });
    }
    if (!isNonEmptyString(m.integrity.bundleDigest) || !SHA256_HEX_RE.test(m.integrity.bundleDigest)) {
      issues.push({ code: 'invalid_bundle_digest', path: 'manifest.integrity.bundleDigest', message: 'bundleDigest must be a 64-char hex digest.' });
    }
  }

  return { ok: issues.length === 0, issues };
}

function stripPathsInValue(value: unknown, counter: { count: number }): unknown {
  if (typeof value === 'string') {
    const replaced = value.replace(LOCAL_HOME_PATH_RE, () => {
      counter.count += 1;
      return '$HOME';
    });
    return replaced;
  }
  if (Array.isArray(value)) return value.map((item) => stripPathsInValue(item, counter));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = stripPathsInValue(v, counter);
    }
    return out;
  }
  return value;
}

/**
 * Sanitizes a workflow definition and bundled tool files for safe cross-user sharing:
 * - Scans for secret leaks via secret-hygiene.ts
 * - Optionally strips host-pinned allowedNodes / node_restricted -> fleet_portable
 * - Optionally replaces host-local user home paths with $HOME
 */
export function sanitizeWorkflowBundleForExport(
  definition: WorkflowDefinitionV1,
  files: WorkflowBundleFileEntryV1[],
  options: WorkflowBundleSanitizeOptionsV1 = {},
): WorkflowBundleSanitizeReportV1 {
  const stripNodePins = options.stripNodePins !== false;
  const stripLocalPaths = options.stripLocalPaths !== false;
  const blockOnSecrets = options.blockOnSecrets !== false;

  const secretFindings: Array<{ location: string; snippet: string }> = [];
  const defJsonRaw = JSON.stringify(definition, null, 2);
  const defSecret = detectSecretsInText(defJsonRaw);
  if (defSecret) {
    secretFindings.push({ location: 'workflow.json', snippet: defSecret });
  }
  for (const file of files) {
    const fSecret = detectSecretsInText(file.content);
    if (fSecret) {
      secretFindings.push({ location: file.path, snippet: fSecret });
    }
  }

  let clonedDef: WorkflowDefinitionV1 = JSON.parse(defJsonRaw) as WorkflowDefinitionV1;
  let strippedNodePins = false;
  if (stripNodePins) {
    if (clonedDef.placement.scope === 'node_restricted' || (clonedDef.placement.allowedNodes && clonedDef.placement.allowedNodes.length > 0)) {
      clonedDef.placement = {
        ...clonedDef.placement,
        scope: 'fleet_portable',
      };
      delete clonedDef.placement.allowedNodes;
      strippedNodePins = true;
    }
    clonedDef.nodes = clonedDef.nodes.map((node) => {
      if (node.allowedNodes && node.allowedNodes.length > 0) {
        strippedNodePins = true;
        const { allowedNodes: _removed, ...rest } = node;
        return rest;
      }
      return node;
    });
  }

  const pathCounter = { count: 0 };
  if (stripLocalPaths) {
    clonedDef = stripPathsInValue(clonedDef, pathCounter) as WorkflowDefinitionV1;
  }

  const sanitizedFiles = files.map((file) => {
    const nextContent = stripLocalPaths
      ? file.content.replace(LOCAL_HOME_PATH_RE, () => {
          pathCounter.count += 1;
          return '$HOME';
        })
      : file.content;
    return {
      ...file,
      content: nextContent,
      sizeBytes: Buffer.byteLength(nextContent, 'utf8'),
    };
  });

  return {
    ok: !(blockOnSecrets && secretFindings.length > 0),
    sanitizedDefinition: clonedDef,
    sanitizedFiles,
    strippedNodePins,
    strippedLocalPathCount: pathCounter.count,
    secretFindings,
  };
}

export function computeBundleDigest(files: WorkflowBundleFileEntryV1[]): string {
  const hash = crypto.createHash('sha256');
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sorted) {
    hash.update(f.path);
    hash.update('\0');
    hash.update(sha256Hex(f.content));
    hash.update('\n');
  }
  return hash.digest('hex');
}

export interface BuildWorkflowBundleInputV1 {
  bundleId?: string;
  version: string;
  definition: WorkflowDefinitionV1;
  tools?: Array<{
    name: string;
    runtime: 'bash' | 'python' | 'node';
    entry?: string;
    description?: string;
    timeoutSeconds?: number;
    content: string;
  }>;
  extraFiles?: WorkflowBundleFileEntryV1[];
  platformRecipes?: WorkflowPlatformRecipesV1;
  pythonLockfile?: string;
  sanitize?: WorkflowBundleSanitizeOptionsV1;
}

export function buildWorkflowBundleV1(input: BuildWorkflowBundleInputV1): {
  ok: boolean;
  bundle?: WorkflowBundleArchiveV1;
  sanitizeReport: WorkflowBundleSanitizeReportV1;
  issues: WorkflowValidationIssueV1[];
} {
  const toolFiles: WorkflowBundleFileEntryV1[] = (input.tools ?? []).map((t) => {
    const ext = t.runtime === 'python' ? 'py' : t.runtime === 'node' ? 'mjs' : 'sh';
    const entryPath = t.entry ?? `tools/${t.name}/run.${ext}`;
    return { path: entryPath, content: t.content, kind: 'file' };
  });
  const allNonWorkflowFiles = [...toolFiles, ...(input.extraFiles ?? [])];

  const sanitizeReport = sanitizeWorkflowBundleForExport(
    input.definition,
    allNonWorkflowFiles,
    input.sanitize,
  );
  if (!sanitizeReport.ok) {
    return {
      ok: false,
      sanitizeReport,
      issues: sanitizeReport.secretFindings.map((f) => ({
        code: 'export_secret_detected',
        path: f.location,
        message: `Blocked bundle export due to potential secret in '${f.location}' (${f.snippet}).`,
      })),
    };
  }

  const wfValidation = validateWorkflowDefinitionV1(sanitizeReport.sanitizedDefinition);
  if (!wfValidation.ok) {
    return { ok: false, sanitizeReport, issues: wfValidation.issues };
  }

  const workflowContent = JSON.stringify(sanitizeReport.sanitizedDefinition, null, 2);
  const workflowSha256 = sha256Hex(workflowContent);
  const files: WorkflowBundleFileEntryV1[] = [
    {
      path: 'workflow.json',
      content: workflowContent,
      kind: 'file',
      sizeBytes: Buffer.byteLength(workflowContent, 'utf8'),
    },
    ...sanitizeReport.sanitizedFiles,
  ];

  const fileMap = new Map(files.map((f) => [f.path, f]));
  const bundledTools: WorkflowBundledToolEntryV1[] = (input.tools ?? []).map((t) => {
    const ext = t.runtime === 'python' ? 'py' : t.runtime === 'node' ? 'mjs' : 'sh';
    const entryPath = t.entry ?? `tools/${t.name}/run.${ext}`;
    const stored = fileMap.get(entryPath);
    return {
      name: t.name,
      runtime: t.runtime,
      entry: entryPath,
      description: t.description,
      timeoutSeconds: t.timeoutSeconds,
      sha256: sha256Hex(stored?.content ?? t.content),
    };
  });

  const bundleId = (input.bundleId ?? sanitizeReport.sanitizedDefinition.workflowId)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');

  const manifest: WorkflowBundleManifestV1 = {
    schemaVersion: WORKFLOW_BUNDLE_MANIFEST_SCHEMA_VERSION,
    bundleId,
    workflowId: sanitizeReport.sanitizedDefinition.workflowId,
    version: input.version,
    minKdkVersion: sanitizeReport.sanitizedDefinition.compatibility?.minKdkVersion ?? '0.7.0',
    workflowFile: 'workflow.json',
    bundledTools: bundledTools.length > 0 ? bundledTools : undefined,
    platformRecipes: input.platformRecipes,
    pythonLockfile: input.pythonLockfile,
    sanitizedForSharing: input.sanitize?.stripNodePins !== false,
    integrity: {
      algorithm: 'sha256',
      workflowSha256,
      bundleDigest: computeBundleDigest(files),
    },
  };

  const manifestCheck = validateWorkflowBundleManifestV1(manifest);
  if (!manifestCheck.ok) {
    return { ok: false, sanitizeReport, issues: manifestCheck.issues };
  }

  return {
    ok: true,
    bundle: { manifest, files },
    sanitizeReport,
    issues: [],
  };
}

/**
 * Pure read-only quarantine inspector for uploaded/shared workflow bundles.
 * Never executes any code or writes to disk.
 */
export function inspectWorkflowBundleV1(bundle: WorkflowBundleArchiveV1): WorkflowBundleInspectionResultV1 {
  const issues: WorkflowValidationIssueV1[] = [];
  const bundledToolsOut: WorkflowBundleInspectionResultV1['bundledTools'] = [];
  const networkEgressHosts: WorkflowBundleInspectionResultV1['networkEgressHosts'] = [];
  const secretFindings: WorkflowBundleInspectionResultV1['secretFindings'] = [];

  if (!isPlainObject(bundle) || !Array.isArray(bundle.files)) {
    return {
      ok: false,
      issues: [{ code: 'invalid_bundle_archive', path: 'bundle', message: 'Bundle must contain manifest and files array.' }],
      bundledTools: [],
      networkEgressHosts: [],
      secretFindings: [],
      totalBytes: 0,
    };
  }

  const manifestCheck = validateWorkflowBundleManifestV1(bundle.manifest);
  issues.push(...manifestCheck.issues);

  if (bundle.files.length > MAX_WORKFLOW_BUNDLE_FILES) {
    issues.push({
      code: 'bundle_too_many_files',
      path: 'files',
      message: `Bundle contains ${bundle.files.length} files, exceeding limit (${MAX_WORKFLOW_BUNDLE_FILES}).`,
    });
  }

  let totalBytes = 0;
  let allEntriesStructurallyValid = true;
  const seenPaths = new Set<string>();
  const fileMap = new Map<string, WorkflowBundleFileEntryV1>();

  for (let i = 0; i < bundle.files.length; i++) {
    const entry = bundle.files[i];
    if (!isPlainObject(entry)) {
      allEntriesStructurallyValid = false;
      issues.push({
        code: 'invalid_bundle_file_entry',
        path: `files[${i}]`,
        message: 'Bundle file entry must be an object.',
      });
      continue;
    }
    if (entry.kind === 'symlink') {
      allEntriesStructurallyValid = false;
      issues.push({
        code: 'bundle_symlink_rejected',
        path: `files[${i}]`,
        message: `Symlink entry '${String(entry.path ?? '')}' is forbidden in workflow bundles.`,
      });
      continue;
    }
    if (!isSafeBundleRelativePath(entry.path)) {
      allEntriesStructurallyValid = false;
      issues.push({
        code: 'bundle_unsafe_path',
        path: `files[${i}].path`,
        message: `Unsafe archive entry path '${String(entry.path ?? '')}' rejected (path traversal/absolute path).`,
      });
      continue;
    }
    if (typeof entry.content !== 'string') {
      allEntriesStructurallyValid = false;
      issues.push({
        code: 'invalid_bundle_file_content',
        path: `files[${i}].content`,
        message: `Bundle file '${entry.path}' content must be a UTF-8 string.`,
      });
      continue;
    }
    if (seenPaths.has(entry.path)) {
      allEntriesStructurallyValid = false;
      issues.push({
        code: 'bundle_duplicate_path',
        path: `files[${i}].path`,
        message: `Duplicate archive entry '${entry.path}'.`,
      });
      continue;
    }
    seenPaths.add(entry.path);
    // Use max(actual UTF-8 bytes, positive declared sizeBytes) so neither
    // spoofed negative/zero sizeBytes nor oversized archive headers can bypass the cap.
    const actualBytes = Buffer.byteLength(entry.content, 'utf8');
    const declaredBytes =
      typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0
        ? entry.sizeBytes
        : 0;
    const bytes = Math.max(actualBytes, declaredBytes);
    totalBytes += bytes;
    fileMap.set(entry.path, entry);

    const secretHit = detectSecretsInText(entry.content);
    if (secretHit) {
      secretFindings.push({ location: entry.path, snippet: secretHit });
    }
  }

  if (totalBytes > MAX_WORKFLOW_BUNDLE_BYTES) {
    issues.push({
      code: 'bundle_size_exceeded',
      path: 'files',
      message: `Bundle total size (${totalBytes} bytes) exceeds limit (${MAX_WORKFLOW_BUNDLE_BYTES} bytes).`,
    });
  }

  if (!manifestCheck.ok) {
    return {
      ok: false,
      issues,
      bundledTools: bundledToolsOut,
      networkEgressHosts,
      secretFindings,
      totalBytes,
    };
  }

  // Verify bundle-wide digest only when every archive entry is structurally valid
  if (allEntriesStructurallyValid) {
    const actualDigest = computeBundleDigest(bundle.files);
    if (actualDigest !== bundle.manifest.integrity.bundleDigest) {
      issues.push({
        code: 'bundle_digest_mismatch',
        path: 'manifest.integrity.bundleDigest',
        message: 'Bundle integrity digest mismatch — archive may have been tampered with.',
      });
    }
  }

  // Verify workflow.json presence, sha256, and P15 schema
  let workflowValidation: WorkflowValidationResultV1 | undefined;
  const wfFile = fileMap.get(bundle.manifest.workflowFile);
  if (!wfFile) {
    issues.push({
      code: 'missing_workflow_file',
      path: 'manifest.workflowFile',
      message: `Declared workflowFile '${bundle.manifest.workflowFile}' not found in archive.`,
    });
  } else {
    const actualWfSha = sha256Hex(wfFile.content);
    if (actualWfSha !== bundle.manifest.integrity.workflowSha256) {
      issues.push({
        code: 'workflow_sha256_mismatch',
        path: 'manifest.integrity.workflowSha256',
        message: 'workflow.json SHA-256 mismatch.',
      });
    }
    try {
      const parsed = JSON.parse(wfFile.content) as WorkflowDefinitionV1;
      workflowValidation = validateWorkflowDefinitionV1(parsed);
      if (!workflowValidation.ok) {
        issues.push(...workflowValidation.issues);
      }
      if (parsed.workflowId !== bundle.manifest.workflowId) {
        issues.push({
          code: 'workflow_id_mismatch',
          path: 'manifest.workflowId',
          message: `Manifest workflowId '${bundle.manifest.workflowId}' does not match workflow.json '${parsed.workflowId}'.`,
        });
      }
      // Collect declared networkEgress for operator review
      const collectEgress = (deps: WorkflowDefinitionV1['runtimeDependencies']) => {
        for (const e of deps?.networkEgress ?? []) {
          networkEgressHosts.push({
            host: e.host,
            port: e.port ?? 443,
            required: e.required !== false,
            reason: e.reason,
          });
        }
      };
      collectEgress(parsed.runtimeDependencies);
      for (const node of parsed.nodes ?? []) {
        collectEgress(node.runtimeDependencies);
      }
    } catch {
      issues.push({
        code: 'invalid_workflow_json',
        path: bundle.manifest.workflowFile,
        message: 'workflow.json could not be parsed as valid JSON.',
      });
    }
  }

  // Verify bundled tools presence and SHA-256
  for (const tool of bundle.manifest.bundledTools ?? []) {
    const tf = fileMap.get(tool.entry);
    if (!tf) {
      issues.push({
        code: 'missing_bundled_tool_file',
        path: tool.entry,
        message: `Bundled tool '${tool.name}' entry '${tool.entry}' is missing from archive.`,
      });
      continue;
    }
    const actualSha = sha256Hex(tf.content);
    if (actualSha !== tool.sha256) {
      issues.push({
        code: 'bundled_tool_sha256_mismatch',
        path: tool.entry,
        message: `Bundled tool '${tool.name}' SHA-256 mismatch.`,
      });
      continue;
    }
    bundledToolsOut.push({
      name: tool.name,
      runtime: tool.runtime,
      entry: tool.entry,
      sha256: tool.sha256,
      codePreview: tf.content,
      sizeBytes: Buffer.byteLength(tf.content, 'utf8'),
    });
  }

  return {
    ok: issues.length === 0,
    issues,
    manifest: bundle.manifest,
    workflowValidation,
    bundledTools: bundledToolsOut,
    networkEgressHosts,
    secretFindings,
    totalBytes,
  };
}
