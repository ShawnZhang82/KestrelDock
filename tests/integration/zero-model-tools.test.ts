import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { ResultSchemaValidator } from '../../dispatcher/core/schema-validator.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { WorkerExecutionContext } from '../../dispatcher/core/types.js';
import { runZeroModelFallback } from '../../dispatcher/core/zero-model-fallback.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Universal Zero-Model Local Tools & Cloud-Guided Custom Tool Development', () => {
  let tmpDir: string;
  let wsDir: string;
  let toolsDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-zero-tools-'));
    wsDir = path.join(tmpDir, 'workspace');
    toolsDir = path.join(tmpDir, 'custom-tools');
    await fsp.mkdir(wsDir, { recursive: true });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const runsDir = path.join(tmpDir, 'runs');
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), runsDir);
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir,
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir: path.join(tmpDir, 'user-roles'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            workersFile: path.join(tmpDir, 'workers.yaml'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            customToolsDir: toolsDir,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
          security: { allowedWorkspaces: [wsDir] },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('executes fs_mkdir/write/edit/read/list/find with path-traversal confinement', async () => {
    const mk = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Create scripts folder',
      inputs: { workspace: wsDir, tool: 'fs_mkdir', tool_args: { path: 'scripts/sub' } },
      wait_seconds: 10,
    });
    assert.equal(mk.status, 'succeeded');

    const wr = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Write sample script',
      inputs: {
        workspace: wsDir,
        tool: 'fs_write',
        tool_args: {
          path: 'scripts/sub/hello.txt',
          content: 'line1\nhello world\nline3\n',
        },
      },
      wait_seconds: 10,
    });
    assert.equal(wr.status, 'succeeded');

    const ed = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Edit sample script',
      inputs: {
        workspace: wsDir,
        tool: 'fs_edit',
        tool_args: {
          path: 'scripts/sub/hello.txt',
          target: 'hello world',
          replacement: 'hello KestrelDock',
        },
      },
      wait_seconds: 10,
    });
    assert.equal(ed.status, 'succeeded');

    const rd = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Read edited lines',
      inputs: {
        workspace: wsDir,
        tool: 'fs_read',
        tool_args: { path: 'scripts/sub/hello.txt', start_line: 2, end_line: 2 },
      },
      wait_seconds: 10,
    });
    assert.equal(rd.status, 'succeeded');
    const rdStats = (rd.result?.['stats'] ?? {}) as { preview?: string };
    assert.equal(rdStats.preview, 'hello KestrelDock');

    const ls = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'List recursively',
      inputs: { workspace: wsDir, tool: 'fs_list', tool_args: { recursive: true } },
      wait_seconds: 10,
    });
    assert.equal(ls.status, 'succeeded');

    const fd = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Find txt files',
      inputs: { workspace: wsDir, tool: 'fs_find', tool_args: { ext: 'txt' } },
      wait_seconds: 10,
    });
    assert.equal(fd.status, 'succeeded');
    const fdStats = (fd.result?.['stats'] ?? {}) as { matches?: string[] };
    assert.ok(fdStats.matches?.includes(path.join('scripts', 'sub', 'hello.txt')));

    // Path traversal outside workspace MUST be blocked
    const escapeTask = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Attempt path escape',
      inputs: { workspace: wsDir, tool: 'fs_read', tool_args: { path: '../../etc/passwd' } },
      wait_seconds: 10,
    });
    assert.equal(escapeTask.status, 'failed');
    assert.equal(escapeTask.error?.code, 'path_traversal_blocked');
  });

  it('runs sys_info and bounded shell_exec while blocking catastrophic commands and read-only mutations', async () => {
    const info = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Probe local runtimes',
      inputs: { workspace: wsDir, tool: 'sys_info' },
      wait_seconds: 10,
    });
    assert.equal(info.status, 'succeeded');
    const infoStats = (info.result?.['stats'] ?? {}) as { available_runtimes?: string[] };
    assert.ok(infoStats.available_runtimes?.includes('node'));

    const sh = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Run safe shell command',
      inputs: {
        workspace: wsDir,
        tool: 'shell_exec',
        tool_args: { command: 'echo "KDK_OK:$KDK_WORKSPACE"' },
      },
      wait_seconds: 10,
    });
    assert.equal(sh.status, 'succeeded');
    const shStats = (sh.result?.['stats'] ?? {}) as { exit_code?: number; stdout_preview?: string };
    assert.equal(shStats.exit_code, 0);
    assert.ok(shStats.stdout_preview?.includes('KDK_OK:'));
    assert.ok(sh.artifacts.some((a) => a.name === 'shell-output.log'));

    // Catastrophic shell command MUST be hard-blocked (either fail-closed at dispatch admission or at execution)
    await assert.rejects(
      async () => {
        const badSh = await dispatcher!.dispatchTask({
          role: 'tool_runner',
          task: 'Dangerous command',
          inputs: { workspace: wsDir, tool: 'shell_exec', tool_args: { command: 'rm -rf /' } },
          wait_seconds: 10,
        });
        if (badSh.status === 'failed' && badSh.error?.code === 'shell_command_blocked') {
          throw Object.assign(new Error(badSh.error.message), { code: badSh.error.code });
        }
      },
      (err: unknown) =>
        err instanceof Error
        && ((err as { code?: string }).code === 'permission_denied'
          || (err as { code?: string }).code === 'shell_command_blocked'),
    );

    // Read-only mode MUST block shell_exec and fs_write, while still allowing sys_info
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask(
          {
            role: 'tool_runner',
            task: 'Should fail on /mcp/ro',
            inputs: { workspace: wsDir, tool: 'shell_exec', tool_args: { command: 'echo hi' } },
          },
          { readOnlyMode: true },
        ),
      (err: unknown) =>
        err instanceof PolicyViolationError && err.code === 'readonly_endpoint_violation',
    );

    const roInfo = await dispatcher!.dispatchTask(
      {
        role: 'tool_runner',
        task: 'Read-only sys_info works',
        inputs: { workspace: wsDir, tool: 'sys_info' },
        wait_seconds: 10,
      },
      { readOnlyMode: true },
    );
    assert.equal(roInfo.status, 'succeeded');
  });

  it('supports cloud-guided custom local tool lifecycle (syntax check, create, list, run with auto-artifacts, delete)', async () => {
    // 1. Broken syntax fails fast and does not leave a broken tool behind
    const broken = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Attempt to create invalid JS tool',
      inputs: {
        workspace: wsDir,
        tool: 'custom_tool_create',
        tool_args: {
          name: 'bad_tool',
          description: 'Invalid syntax test',
          runtime: 'node',
          code: 'function oops( { return 1;',
        },
      },
      wait_seconds: 10,
    });
    assert.equal(broken.status, 'failed');

    // 2. Create a valid Node.js custom tool that writes an SVG chart artifact into $KDK_ARTIFACTS_DIR
    const created = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Develop reusable SVG badge generator tool',
      inputs: {
        workspace: wsDir,
        tool: 'custom_tool_create',
        tool_args: {
          name: 'svg_badge',
          description: 'Generates a custom SVG badge artifact from label and value',
          runtime: 'node',
          code: `
import fs from 'node:fs';
import path from 'node:path';
const args = JSON.parse(process.env.KDK_TOOL_ARGS || '{}');
const label = String(args.label || 'KestrelDock');
const value = String(args.value || 'OK');
const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="220" height="32"><text x="8" y="20">\${label}: \${value}</text></svg>\`;
const outPath = path.join(process.env.KDK_ARTIFACTS_DIR, 'badge.svg');
fs.writeFileSync(outPath, svg, 'utf8');
console.log(JSON.stringify({ ok: true, label, value, file: 'badge.svg' }));
          `.trim(),
        },
      },
      wait_seconds: 10,
    });
    assert.equal(created.status, 'succeeded');

    // 3. List custom tools -> svg_badge is discovered
    const listed = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'List registered custom tools',
      inputs: { workspace: wsDir, tool: 'custom_tool_list' },
      wait_seconds: 10,
    });
    assert.equal(listed.status, 'succeeded');
    const listStats = (listed.result?.['stats'] ?? {}) as { count?: number; tools?: Array<{ name: string }> };
    assert.equal(listStats.count, 1);
    assert.equal(listStats.tools?.[0]?.name, 'svg_badge');

    // 4. Execute custom tool -> auto-collects badge.svg as a first-class downloadable artifact
    //    AND mirrors outputs + conversation summary under outputs/ & conversations/!
    const ran = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Run svg_badge tool',
      inputs: {
        workspace: wsDir,
        tool: 'custom_tool_run',
        tool_args: {
          name: 'svg_badge',
          args: { label: 'Winter', value: '2026' },
        },
      },
      wait_seconds: 10,
    });
    assert.equal(ran.status, 'succeeded');
    assert.ok(ran.artifacts.some((a) => a.name === 'badge.svg'));
    const svgChunk = await dispatcher!.getArtifact(ran.run_id, 'badge.svg');
    assert.ok(svgChunk.content.includes('Winter: 2026'));

    // Verify ~/.kestreldock default path resolution & mirrored output/conversation export
    const defaultCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    assert.equal(defaultCfg.paths.userDataDir, path.join(os.homedir(), '.kestreldock'));
    assert.equal(defaultCfg.paths.outputsDir, path.join(os.homedir(), '.kestreldock', 'outputs'));
    assert.equal(
      defaultCfg.paths.conversationsDir,
      path.join(os.homedir(), '.kestreldock', 'conversations'),
    );
    assert.ok(ran.output_files?.some((p) => p.endsWith(`${ran.run_id}_badge.svg`)));
    assert.ok(ran.conversation_log && ran.conversation_log.endsWith(`${ran.run_id}.md`));
    const convText = await fsp.readFile(ran.conversation_log!, 'utf8');
    assert.ok(convText.includes('Run svg_badge tool'));
    assert.ok(convText.includes('badge.svg'));

    // 5. Delete custom tool
    const del = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Delete svg_badge tool',
      inputs: { workspace: wsDir, tool: 'custom_tool_delete', tool_args: { name: 'svg_badge' } },
      wait_seconds: 10,
    });
    assert.equal(del.status, 'succeeded');

    const listedAfter = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Confirm deleted',
      inputs: { workspace: wsDir, tool: 'custom_tool_list' },
      wait_seconds: 10,
    });
    const afterStats = (listedAfter.result?.['stats'] ?? {}) as { count?: number };
    assert.equal(afterStats.count, 0);
  });

  it('returns a schema-valid UI Inspector zero-model result with string-array detected text', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const role = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
      userRolesDir: path.join(tmpDir, 'empty-user-roles'),
    }).requireEnabled('general/ui_inspector');
    const resultSchema = JSON.parse(
      await fsp.readFile(path.join(PROJECT_ROOT, 'schemas/ui-inspector-result.json'), 'utf8'),
    ) as Record<string, unknown>;
    const runDir = path.join(tmpDir, 'ui-inspector-fallback');
    const runsDir = path.join(tmpDir, 'ui-inspector-runs');
    await fsp.mkdir(runDir, { recursive: true });
    const store = new StateStore(path.join(tmpDir, 'ui-inspector.sqlite'), runsDir);
    try {
      const ctx: WorkerExecutionContext = {
        runId: 'run_ui_inspector_zero_model',
        role,
        request: {
          role: 'general/ui_inspector',
          task: '检查首页截图',
          inputs: { workspace: wsDir, paths: ['screens/home.png'] },
        },
        workspace: {
          workdir: wsDir,
          sourcePath: wsDir,
          baseRevision: 'zero-model',
          isDirty: false,
          isIsolatedWorktree: false,
          cleanup: async () => {},
        },
        runDir,
        artifactsDir: runDir,
        prePipelineArtifacts: [],
        prePipelineSummaryText: '',
        platform: createGenericPlatformProvider(),
        structuredOutputMode: 'extract_markdown',
        resultSchema,
        timeoutMs: 1000,
        signal: new AbortController().signal,
        onPid: () => {},
        onEvent: () => {},
      };
      const output = await runZeroModelFallback(ctx, store, 'ECONNREFUSED');
      const structured = output.structuredResult;
      assert.ok(structured);
      assert.deepEqual(structured['inspected_images'], ['screens/home.png']);
      assert.deepEqual(structured['issues'], []);
      assert.ok(Array.isArray(structured['detected_text']));
      assert.ok(structured['detected_text'].every((entry) => typeof entry === 'string'));
      const validated = new ResultSchemaValidator().validateObject(
        'general/ui_inspector',
        resultSchema,
        structured,
      );
      assert.equal(validated.valid, true, validated.errors?.join('; '));
    } finally {
      store.close();
    }
  });
});
