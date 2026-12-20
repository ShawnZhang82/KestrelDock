import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateWorkflowDefinitionV1,
  compileRuntimeDependenciesToCapabilityRequirementsV1,
  buildWorkflowBundleV1,
  inspectWorkflowBundleV1,
  sanitizeWorkflowBundleForExport,
  isSafeBundleRelativePath,
  MAX_WORKFLOW_BUNDLE_BYTES,
  type WorkflowDefinitionV1,
  type WorkflowRuntimeDependenciesV1,
} from '../../dispatcher/pro/index.js';
import { validateNodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';

function makePortableWorkflow(overrides: Partial<WorkflowDefinitionV1> = {}): WorkflowDefinitionV1 {
  return {
    schemaVersion: 1,
    workflowId: 'topic-to-narrated-video',
    name: 'Topic to Narrated Video',
    owner: 'AstroKai',
    description: 'Portable multi-node video pipeline',
    tags: ['p21', 'video'],
    inputSchema: {
      fields: {
        topic: { type: 'string', required: true },
      },
    },
    outputSchema: {
      fields: {
        hardsub_mp4: { type: 'artifact_ref', required: true },
      },
    },
    permissionRequirements: {
      maxTier: 'execute',
      allowedTools: ['custom_tool_run', 'read'],
    },
    compatibility: {
      minKdkVersion: '0.7.0',
    },
    placement: {
      scope: 'node_restricted',
      strategy: 'per_stage',
      allowedNodes: ['kdk-hub', 'mac-m5'],
    },
    runtimeDependencies: {
      schemaVersion: 1,
      binaries: [{ name: 'ffmpeg' }, { name: 'soffice' }, { name: 'pdftoppm', optional: true }],
      pythonEnv: {
        envId: 'topic-video',
        manager: 'uv',
        minPython: '3.11',
        packages: ['matplotlib>=3.9', 'python-pptx>=1.0', 'edge-tts>=7.0'],
      },
      fonts: [{ family: 'Noto Sans CJK SC' }],
      networkEgress: [
        {
          host: 'speech.platform.bing.com',
          port: 443,
          required: true,
          reason: 'Synthesize neural voiceover via edge-tts',
        },
      ],
    },
    maxParallel: 4,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'encode_video',
        kind: 'worker_tool',
        dependsOn: [],
        allowedNodes: ['kdk-hub'],
        requiredPermissionTier: 'execute',
        toolName: 'custom_tool_run',
        toolArgs: {
          name: 'encode_topic_video',
          workspace: '/home/ubuntu/.kestreldock/pipelines/topic-video',
        },
        runtimeDependencies: {
          schemaVersion: 1,
          customTools: [
            {
              name: 'encode_topic_video',
              runtime: 'bash',
              sha256: 'a'.repeat(64),
            },
          ],
        },
      },
    ],
    edges: [],
    ...overrides,
  };
}

test('P21.1: WorkflowDefinitionV1 validates valid workflow-level & node-level runtimeDependencies', () => {
  const wf = makePortableWorkflow();
  const res = validateWorkflowDefinitionV1(wf);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

test('P21.1: WorkflowDefinitionV1 rejects malformed runtimeDependencies fields', () => {
  const badDeps: WorkflowRuntimeDependenciesV1 = {
    schemaVersion: 1,
    binaries: [{ name: 'bad bin; rm -rf /' }],
    customTools: [{ name: 'BAD TOOL', sha256: 'not-a-sha' }],
    pythonEnv: { envId: 'BAD ENV', manager: 'uv', packages: [] },
    networkEgress: [{ host: '', port: 70000, reason: '' }],
  };
  const wf = makePortableWorkflow({ runtimeDependencies: badDeps });
  const res = validateWorkflowDefinitionV1(wf);
  assert.equal(res.ok, false);
  const codes = new Set(res.issues.map((i) => i.code));
  assert.ok(codes.has('invalid_runtime_binary_name'));
  assert.ok(codes.has('invalid_runtime_custom_tool_name'));
  assert.ok(codes.has('invalid_runtime_custom_tool_sha256'));
  assert.ok(codes.has('invalid_runtime_python_env_id'));
  assert.ok(codes.has('invalid_runtime_python_packages'));
  assert.ok(codes.has('invalid_runtime_egress_host'));
  assert.ok(codes.has('invalid_runtime_egress_port'));
  assert.ok(codes.has('missing_runtime_egress_reason'));
});

test('P21.1: compileRuntimeDependenciesToCapabilityRequirementsV1 emits valid P13.7 requirements', () => {
  const wf = makePortableWorkflow();
  const reqSet = compileRuntimeDependenciesToCapabilityRequirementsV1(wf.runtimeDependencies);
  assert.equal(validateNodeCapabilityRequirementSetV1(reqSet), true);
  const keys = reqSet.hardRequirements.map((r) => r.key);
  assert.ok(keys.includes('binary.ffmpeg.available'));
  assert.ok(keys.includes('binary.soffice.available'));
  assert.ok(!keys.includes('binary.pdftoppm.available'), 'optional binary must not become hard requirement');
  assert.ok(keys.includes('runtime.python_env.topic-video.ready'));
  assert.ok(keys.includes('font.cjk.available'));
  assert.ok(keys.includes('network.egress.internet'));
});

test('P21.1: buildWorkflowBundleV1 sanitizes node pins & local paths and round-trips inspectWorkflowBundleV1', () => {
  const wf = makePortableWorkflow();
  const built = buildWorkflowBundleV1({
    version: '1.0.0',
    definition: wf,
    tools: [
      {
        name: 'encode_topic_video',
        runtime: 'bash',
        content: '#!/usr/bin/env bash\nDIR="/Users/alice/.kestreldock/pipelines/topic-video"\necho "$DIR"\n',
      },
    ],
    platformRecipes: {
      linux_apt: { packages: ['ffmpeg', 'libreoffice-impress'], requiresPrivilege: true },
      darwin_brew: { formulae: ['ffmpeg', 'poppler'], casks: ['libreoffice'], requiresPrivilege: false },
    },
  });

  assert.equal(built.ok, true, JSON.stringify(built.issues));
  assert.ok(built.bundle);
  assert.equal(built.sanitizeReport.strippedNodePins, true);
  assert.ok(built.sanitizeReport.strippedLocalPathCount >= 2);
  assert.equal(built.sanitizeReport.sanitizedDefinition.placement.scope, 'fleet_portable');
  assert.equal(built.sanitizeReport.sanitizedDefinition.placement.allowedNodes, undefined);
  assert.equal(built.sanitizeReport.sanitizedDefinition.nodes[0]?.allowedNodes, undefined);

  const inspected = inspectWorkflowBundleV1(built.bundle);
  assert.equal(inspected.ok, true, JSON.stringify(inspected.issues));
  assert.equal(inspected.bundledTools.length, 1);
  assert.ok(inspected.bundledTools[0]?.codePreview.includes('$HOME/.kestreldock/pipelines/topic-video'));
  assert.equal(inspected.networkEgressHosts.length, 1);
  assert.equal(inspected.networkEgressHosts[0]?.host, 'speech.platform.bing.com');
});

test('P21.1: export sanitizer blocks bundles containing leaked secrets', () => {
  const wf = makePortableWorkflow();
  const built = buildWorkflowBundleV1({
    version: '1.0.0',
    definition: wf,
    tools: [
      {
        name: 'encode_topic_video',
        runtime: 'bash',
        content: '#!/usr/bin/env bash\nexport OPENAI_API_KEY="sk-1234567890abcdef1234567890abcdef"\n',
      },
    ],
  });
  assert.equal(built.ok, false);
  assert.equal(built.issues[0]?.code, 'export_secret_detected');
  assert.equal(built.sanitizeReport.secretFindings.length, 1);
});

test('P21.1: inspectWorkflowBundleV1 rejects Zip-Slip paths, symlinks, size abuse, and SHA-256 tampering', () => {
  assert.equal(isSafeBundleRelativePath('../evil.sh'), false);
  assert.equal(isSafeBundleRelativePath('/etc/passwd'), false);
  assert.equal(isSafeBundleRelativePath('tools\\run.sh'), false);
  assert.equal(isSafeBundleRelativePath('tools/encode_topic_video/run.sh'), true);

  const built = buildWorkflowBundleV1({
    version: '1.0.0',
    definition: makePortableWorkflow(),
    tools: [{ name: 'encode_topic_video', runtime: 'bash', content: '#!/usr/bin/env bash\necho ok\n' }],
  });
  assert.equal(built.ok, true);
  const base = built.bundle!;

  // 1) Tampered tool script SHA-256
  const tampered = structuredClone(base);
  tampered.files[1]!.content += '\nrm -rf /\n';
  const tamperedRes = inspectWorkflowBundleV1(tampered);
  assert.equal(tamperedRes.ok, false);
  const tamperedCodes = new Set(tamperedRes.issues.map((i) => i.code));
  assert.ok(tamperedCodes.has('bundle_digest_mismatch'));
  assert.ok(tamperedCodes.has('bundled_tool_sha256_mismatch'));

  // 2) Path traversal & symlink injection
  const unsafeArchive = structuredClone(base);
  unsafeArchive.files.push({ path: '../escape.sh', content: 'echo pwn', kind: 'file' });
  unsafeArchive.files.push({ path: 'tools/link.sh', content: '/etc/shadow', kind: 'symlink' });
  const unsafeRes = inspectWorkflowBundleV1(unsafeArchive);
  assert.equal(unsafeRes.ok, false);
  const unsafeCodes = new Set(unsafeRes.issues.map((i) => i.code));
  assert.ok(unsafeCodes.has('bundle_unsafe_path'));
  assert.ok(unsafeCodes.has('bundle_symlink_rejected'));

  // 3) Oversized archive
  const hugeArchive = structuredClone(base);
  hugeArchive.files.push({
    path: 'assets/huge.bin',
    content: 'x',
    kind: 'file',
    sizeBytes: MAX_WORKFLOW_BUNDLE_BYTES + 1,
  });
  const hugeRes = inspectWorkflowBundleV1(hugeArchive);
  assert.equal(hugeRes.ok, false);
  assert.ok(hugeRes.issues.some((i) => i.code === 'bundle_size_exceeded'));
});

test('P21.1: sanitizeWorkflowBundleForExport preserves node pins when stripNodePins=false', () => {
  const wf = makePortableWorkflow();
  const report = sanitizeWorkflowBundleForExport(wf, [], { stripNodePins: false, stripLocalPaths: false });
  assert.equal(report.ok, true);
  assert.equal(report.strippedNodePins, false);
  assert.equal(report.sanitizedDefinition.placement.scope, 'node_restricted');
  assert.deepEqual(report.sanitizedDefinition.placement.allowedNodes, ['kdk-hub', 'mac-m5']);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkflowPlacementV1 } from '../../dispatcher/pro/index.js';
import { probeLocalRuntimeDependencies } from '../../dispatcher/core/node-capability-probes.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

test('P21.2: probeLocalRuntimeDependencies reports binaries, custom tools with sha256, persistent python envs, fonts, and egress', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p21-probe-'));
  const toolsDir = path.join(tmpDir, 'tools');
  const envsDir = path.join(tmpDir, 'envs');
  fs.mkdirSync(path.join(toolsDir, 'demo_tool'), { recursive: true });
  fs.writeFileSync(
    path.join(toolsDir, 'demo_tool', 'tool.yaml'),
    'name: demo_tool\ndescription: demo\nruntime: bash\nentry: run.sh\ntimeout_seconds: 30\n',
    'utf8',
  );
  fs.writeFileSync(path.join(toolsDir, 'demo_tool', 'run.sh'), '#!/usr/bin/env bash\necho hi\n', 'utf8');
  fs.mkdirSync(path.join(envsDir, 'topic-video', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(envsDir, 'topic-video', 'bin', 'python'), '', 'utf8');

  try {
    const facts = probeLocalRuntimeDependencies({
      customToolsDir: toolsDir,
      envsDir,
      allowlistedBinaries: ['node', 'nonexistent_binary_xyz_999'],
    });
    const byKey = new Map(facts.map((f) => [f.key, f.value]));
    assert.equal(byKey.get('binary.node.available'), true);
    assert.equal(byKey.get('binary.nonexistent_binary_xyz_999.available'), false);
    assert.equal(byKey.get('tool.custom.demo_tool.available'), true);
    assert.match(String(byKey.get('tool.custom.demo_tool.sha256')), /^[a-f0-9]{64}$/);
    assert.equal(byKey.get('runtime.python_env.topic-video.ready'), true);
    assert.equal(typeof byKey.get('font.cjk.available'), 'boolean');
    assert.equal(typeof byKey.get('network.egress.internet'), 'boolean');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P21.2: resolveWorkflowPlacementV1 compiles runtimeDependencies and emits per-node dependencyDiff', () => {
  const now = Date.now();
  const collectedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 60_000).toISOString();

  const makeSnap = (nodeId: string, ready: boolean): NodeCapabilitySnapshotV1 => ({
    schemaVersion: 1,
    node: { id: nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.6.1', probeVersion: '1.0.0' },
    collectedAt,
    expiresAt,
    freshnessTtlMs: 60_000,
    capabilities: [
      { key: 'binary.ffmpeg.available', temporalClass: 'static', unit: 'none', value: true, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'binary.soffice.available', temporalClass: 'static', unit: 'none', value: ready, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'tool.custom.encode_topic_video.available', temporalClass: 'dynamic', unit: 'none', value: ready, evidence: { state: 'probed', source: 'tool_discovery', observedAt: collectedAt, expiresAt } },
      { key: 'tool.custom.encode_topic_video.sha256', temporalClass: 'dynamic', unit: 'none', value: ready ? 'a'.repeat(64) : 'b'.repeat(64), evidence: { state: 'probed', source: 'tool_discovery', observedAt: collectedAt, expiresAt } },
      { key: 'runtime.python_env.topic-video.ready', temporalClass: 'dynamic', unit: 'none', value: ready, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'font.cjk.available', temporalClass: 'static', unit: 'none', value: true, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'network.egress.internet', temporalClass: 'dynamic', unit: 'none', value: true, evidence: { state: 'declared', source: 'configuration', observedAt: collectedAt, expiresAt } },
    ],
  });

  const wf = makePortableWorkflow({
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    nodes: [
      {
        ...makePortableWorkflow().nodes[0]!,
        allowedNodes: undefined,
      },
    ],
  });

  const res = resolveWorkflowPlacementV1(
    wf,
    [
      { nodeId: 'kdk-hub', snapshot: makeSnap('kdk-hub', true) },
      { nodeId: 'mac-m5', snapshot: makeSnap('mac-m5', false) },
    ],
    now,
  );

  assert.equal(res.ok, true);
  assert.equal(res.stages.length, 1);
  const st = res.stages[0]!;
  assert.equal(st.selectedNodeId, 'kdk-hub');
  assert.ok(st.dependencyDiff);
  assert.equal(st.dependencyDiff['kdk-hub']?.status, 'ready');
  assert.equal(st.dependencyDiff['mac-m5']?.status, 'missing_dependencies');
  assert.deepEqual(st.dependencyDiff['mac-m5']?.missingBinaries, ['soffice']);
  assert.deepEqual(st.dependencyDiff['mac-m5']?.missingCustomTools, ['encode_topic_video']);
  assert.deepEqual(st.dependencyDiff['mac-m5']?.mismatchedCustomTools, ['encode_topic_video']);
  assert.deepEqual(st.dependencyDiff['mac-m5']?.missingPythonEnvs, ['topic-video']);
  assert.ok(st.dependencyDiff['mac-m5']?.suggestedRecipe?.includes('soffice'));
});
