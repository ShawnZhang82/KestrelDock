import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function loadPureWebModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(PROJECT_ROOT, relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      throw new Error(`Unexpected runtime import in pure module: ${id}`);
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return mod.exports;
}

test('P48 Dashboard normalizers and payload builders preserve blinded arena, interrogate, and reasoning_budget', () => {
  const { normalizeTeamRunSummary } = loadPureWebModule('web/src/lib/domain-normalizers.ts');
  const { buildBindingsSavePayload } = loadPureWebModule(
    'web/src/features/settings/models/backend-form-model.ts',
  );
  const normalized = normalizeTeamRunSummary({
    teamRunId: 'tr_p48_1',
    mode: 'interrogate',
    status: 'succeeded',
    prompt: 'Stress test cancel path',
    judgeVerdict: {
      winnerTeamId: null,
      rationale: '1 verified finding',
      blinded: true,
      candidateLabels: { 'Candidate A': 'team_a' },
      crossVendorStatus: 'verified',
      judgeVendor: 'google',
      participantVendors: ['anthropic', 'openai'],
      swapOrderChecked: true,
      positionBiasDetected: false,
      graftSummary: 'Merged base with idempotency guard',
      graftedFromTeamIds: ['team_b'],
      interrogateReport: {
        intent: 'Race-free cancel',
        verifiedFindings: [
          {
            title: 'Cancel race',
            severity: 'high',
            command: 'node --test cancel.test.js',
            observedOutput: 'FAIL',
            expectedBehavior: 'Status transitions to cancelled',
            rootCause: 'Missing guard',
            reportedBy: ['team_a'],
          },
        ],
        droppedCountsByReviewer: { team_a: 2 },
        totalRawFindings: 3,
        totalVerifiedFindings: 1,
        totalDroppedFindings: 2,
        reviewerCount: 1,
        decidedAt: '2026-12-30T10:00:00Z',
      },
    },
  });

  assert.equal(normalized.mode, 'interrogate');
  assert.equal(normalized.judgeVerdict?.blinded, true);
  assert.equal(normalized.judgeVerdict?.crossVendorStatus, 'verified');
  assert.equal(normalized.judgeVerdict?.swapOrderChecked, true);
  assert.equal(normalized.judgeVerdict?.graftSummary, 'Merged base with idempotency guard');
  assert.equal(normalized.judgeVerdict?.interrogateReport?.totalVerifiedFindings, 1);

  const payload = buildBindingsSavePayload(
    {
      coding_deep: {
        backend: 'local_llm',
        model_id: 'qwen-32b',
        reasoning_mode: 'medium',
        fallbacksText: '',
      },
    },
    false,
    'medium',
  );
  assert.equal(payload.reasoning_budget, 'medium');
});

test('P48 Dashboard HTTP API serves reasoning_budget and project verification CRUD/scaffold end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p48-web-'));
  let web: KestrelDockWebServer | null = null;
  let store: StateStore | null = null;
  try {
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      projectsDir: path.join(tmpDir, 'projects'),
      projectsFile: path.join(tmpDir, 'projects.yaml'),
      backendsFile: path.join(tmpDir, 'backends.yaml'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    store = new StateStore(paths.sqliteDb, paths.runsDir);
    const dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseConfig, paths },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
    const { url } = await web.start();

    // 1. Reasoning budget GET -> PUT -> GET round-trip
    const getBefore = await fetch(`${url}/api/backends`).then((r) => r.json() as Promise<Record<string, unknown>>);
    assert.equal(getBefore['reasoning_budget'], 'large');

    const putRes = await fetch(`${url}/api/backends/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reasoning_budget: 'small' }),
    });
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as { snapshot?: { reasoning_budget?: string } };
    assert.equal(putBody.snapshot?.reasoning_budget, 'small');

    const getAfter = await fetch(`${url}/api/backends`).then((r) => r.json() as Promise<Record<string, unknown>>);
    assert.equal(getAfter['reasoning_budget'], 'small');

    // 2. Project Verification scaffold -> GET -> PUT invalid blocked
    const createProj = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p48-demo', title: 'P48 Demo' }),
    });
    assert.equal(createProj.status, 201);

    const scaffoldRes = await fetch(`${url}/api/projects/p48-demo/verification/scaffold`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ persist: true }),
    });
    assert.equal(scaffoldRes.status, 200);
    const scaffoldBody = (await scaffoldRes.json()) as {
      persisted?: boolean;
      verification?: { app_name?: string };
      audit?: { ok?: boolean };
    };
    assert.equal(scaffoldBody.persisted, true);
    assert.equal(scaffoldBody.audit?.ok, true);
    assert.equal(scaffoldBody.verification?.app_name, 'P48 Demo');

    const getVer = await fetch(`${url}/api/projects/p48-demo/verification`).then(
      (r) => r.json() as Promise<{ verification?: { app_name?: string } }>,
    );
    assert.equal(getVer.verification?.app_name, 'P48 Demo');

    // Invalid spec (pkill in cleanup) must be rejected with HTTP 400
    const badPut = await fetch(`${url}/api/projects/p48-demo/verification`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        verification: {
          ...scaffoldBody.verification,
          cleanup: { command: 'pkill -9 node', kill_owned_only: true },
        },
      }),
    });
    assert.equal(badPut.status, 400);
  } finally {
    if (web) await web.close();
    if (store) store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
