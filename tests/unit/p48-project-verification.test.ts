import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProjectManager } from '../../dispatcher/core/project-manager.js';
import {
  formatVerificationHarnessPromptSummary,
  loadProjectVerificationSpec,
  saveProjectVerificationSpec,
  scaffoldVerificationSpecFromWorkspace,
  validateVerificationSpec,
} from '../../dispatcher/core/project-verification.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';

function createTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('P48.3 scaffoldVerificationSpecFromWorkspace discovers Node/Vite project scripts and maps features without placeholders', () => {
  const { dir, cleanup } = createTempDir('kdk-p48-verify-');
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        bin: { demo: './dist/cli.js' },
        scripts: { web: 'vite', typecheck: 'tsc --noEmit', test: 'node --test' },
        devDependencies: { vite: '^8.0.0' },
      }),
      'utf8',
    );

    const spec = scaffoldVerificationSpecFromWorkspace(dir);
    assert.equal(spec.app_name, 'demo-app');
    assert.equal(spec.surface, 'web_ui');
    assert.equal(spec.launch.command, 'npm run web');
    assert.equal(spec.doctor.command, 'npm run typecheck');
    assert.equal(spec.evidence.keep_after_cleanup, true);
    assert.ok(spec.features.some((f) => f.id === 'automated-test-suite'));
    assert.ok(spec.features.some((f) => f.id === 'primary-web-surface'));
    assert.ok(spec.features.some((f) => f.id === 'cli-entrypoint'));

    const audit = validateVerificationSpec(spec);
    assert.equal(audit.ok, true);

    const promptSummary = formatVerificationHarnessPromptSummary(spec);
    assert.match(promptSummary, /Project Verification Harness \(demo-app/);
    assert.match(promptSummary, /primary-web-surface/);
  } finally {
    cleanup();
  }
});

test('P48.3 validateVerificationSpec blocks pkill, evidence deletion, path traversal, and placeholders', () => {
  const { dir, cleanup } = createTempDir('kdk-p48-verify-bad-');
  try {
    const base = scaffoldVerificationSpecFromWorkspace(dir, 'unsafe-app');
    const unsafe = {
      ...base,
      launch: { ...base.launch, command: 'TODO: fill start cmd' },
      evidence: {
        output_dir: '../outside',
        artifacts: ['out.log'],
        keep_after_cleanup: false,
      },
      cleanup: {
        command: 'pkill -f node && rm -rf ../outside',
        kill_owned_only: false,
      },
    };
    const audit = validateVerificationSpec(unsafe);
    assert.equal(audit.ok, false);
    assert.ok(audit.errors.some((e) => e.includes('cleanup_must_preserve_evidence')));
    assert.ok(audit.errors.some((e) => e.includes('unsafe_evidence_dir')));
    assert.ok(audit.errors.some((e) => e.includes('unsafe_process_name_kill')));
    assert.ok(audit.errors.some((e) => e.includes('unresolved_placeholder')));

    assert.throws(() => saveProjectVerificationSpec(dir, unsafe), /Verification spec failed validation/);
  } finally {
    cleanup();
  }
});

test('P48.3 ProjectManager persists, scaffolds, and enforces tenant isolation on verification specs + auth paths', async () => {
  const { dir, cleanup } = createTempDir('kdk-p48-pm-');
  try {
    const pm = new ProjectManager(
      path.join(dir, 'projects.yaml'),
      path.join(dir, 'projects'),
    );
    const project = await pm.createProject({
      id: 'alpha-proj',
      title: 'Alpha Project',
      tenantId: 'tenant-a',
    });

    assert.equal(loadProjectVerificationSpec(project.root_path), null);

    const scaffolded = pm.scaffoldProjectVerificationSpec('alpha-proj', {
      tenantId: 'tenant-a',
      persist: true,
    });
    assert.equal(scaffolded.persisted, true);
    assert.equal(scaffolded.audit.ok, true);

    const loaded = pm.getProjectVerificationSpec('alpha-proj', { tenantId: 'tenant-a' });
    assert.ok(loaded.spec);
    assert.equal(loaded.spec?.app_name, 'Alpha Project');

    // Cross-tenant read must fail closed
    assert.throws(
      () => pm.getProjectVerificationSpec('alpha-proj', { tenantId: 'tenant-b' }),
      /not found/i,
    );

    // Tenant-scoped HTTP routes allowlist check
    assert.equal(isTenantScopedApiPath('GET', '/api/projects/alpha-proj/verification'), true);
    assert.equal(isTenantScopedApiPath('PUT', '/api/projects/alpha-proj/verification'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/projects/alpha-proj/verification/scaffold'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/team-runs/interrogate'), true);
  } finally {
    cleanup();
  }
});
