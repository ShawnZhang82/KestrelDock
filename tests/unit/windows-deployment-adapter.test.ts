import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  selectDeploymentPlatformAdapter,
  WindowsScheduledTaskDeploymentAdapter,
} from '../../dispatcher/core/deployment-adapters.js';
import { DeploymentProfileV1Schema } from '../../dispatcher/core/deployment-profile.js';
import { CustomDeploymentStrategyV1Schema } from '../../dispatcher/core/deployment-strategy.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

function makeWindowsProfile(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    node_id: 'allen-winpad',
    owner: { scope: 'platform' },
    deploy_enabled: true,
    purpose: 'production',
    platform: {
      os: 'windows',
      architecture: 'x64',
      runtime: 'node24',
    },
    adapter: 'windows_scheduled_task',
    channel: 'stable',
    install: {
      service_name: 'KestrelDockServe',
      service_manager: 'scheduled_task',
      install_root: 'C:\\Users\\root\\.kestreldock\\releases',
      node_executable: 'D:\\Program Files\\nodejs\\node.exe',
    },
    secret_refs: [],
    ...overrides,
  };
}

describe('P13.8 Windows Scheduled Task deployment adapter', () => {
  it('validates Windows Scheduled Task profile schema and rejects mismatched OS or unsafe paths', () => {
    const valid = DeploymentProfileV1Schema.parse(makeWindowsProfile());
    assert.equal(valid.adapter, 'windows_scheduled_task');
    assert.equal(valid.install.service_manager, 'scheduled_task');

    // Mismatched OS
    assert.throws(() =>
      DeploymentProfileV1Schema.parse(
        makeWindowsProfile({ platform: { os: 'linux', architecture: 'x64', runtime: 'node22' } }),
      ),
    );

    // Mismatched service manager
    assert.throws(() =>
      DeploymentProfileV1Schema.parse(
        makeWindowsProfile({
          install: {
            service_name: 'KestrelDockServe',
            service_manager: 'systemd',
            install_root: 'C:\\Users\\root\\.kestreldock',
          },
        }),
      ),
    );

    // Development-purpose node cannot enable deployment
    assert.throws(() =>
      DeploymentProfileV1Schema.parse(makeWindowsProfile({ purpose: 'development', deploy_enabled: true })),
    );

    // Path traversal or command injection in node_executable
    assert.throws(() =>
      DeploymentProfileV1Schema.parse(
        makeWindowsProfile({
          install: {
            service_name: 'KestrelDockServe',
            service_manager: 'scheduled_task',
            install_root: 'C:\\Users\\root\\.kestreldock',
            node_executable: 'C:\\Windows\\..\\System32\\cmd.exe',
          },
        }),
      ),
    );
    assert.throws(() =>
      DeploymentProfileV1Schema.parse(
        makeWindowsProfile({
          install: {
            service_name: 'KestrelDockServe',
            service_manager: 'scheduled_task',
            install_root: 'C:\\Users\\root\\.kestreldock',
            node_executable: 'D:\\nodejs\\node.exe; calc.exe',
          },
        }),
      ),
    );
  });

  it('selects WindowsScheduledTaskDeploymentAdapter, matches win32 capability snapshot, and renders safe launcher', () => {
    const profile = DeploymentProfileV1Schema.parse(makeWindowsProfile());
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 60_000).toISOString();
    const snapshot: NodeCapabilitySnapshotV1 = {
      schemaVersion: 1,
      node: { id: 'allen-winpad', trustZone: 'private_lan' },
      producer: { name: 'kestreldock', version: '0.7.3', probeVersion: '1.0.0' },
      collectedAt: now,
      expiresAt: exp,
      freshnessTtlMs: 60_000,
      capabilities: [
        {
          key: 'platform.os',
          temporalClass: 'static',
          unit: 'none',
          value: 'win32',
          evidence: { state: 'probed', source: 'node_probe', observedAt: now, expiresAt: exp },
        },
        {
          key: 'platform.arch',
          temporalClass: 'static',
          unit: 'none',
          value: 'x64',
          evidence: { state: 'probed', source: 'node_probe', observedAt: now, expiresAt: exp },
        },
      ],
    };
    const artifact = {
      version: '0.7.3',
      gitCommit: 'abcdef1234567890',
      platform: 'windows' as const,
      arch: 'x64',
      sha256: 'a'.repeat(64),
    };

    const adapter = selectDeploymentPlatformAdapter(profile, {
      artifact,
      capabilitySnapshot: snapshot,
    });
    assert.ok(adapter instanceof WindowsScheduledTaskDeploymentAdapter);

    const plan = adapter.buildInstallPlan(profile, artifact);
    assert.equal(plan.adapter, 'windows_scheduled_task');
    assert.equal(plan.serviceManager, 'scheduled_task');
    assert.equal(plan.releaseDirName, 'v0.7.3-abcdef123456');
    assert.equal(plan.currentSymlinkPath, 'C:\\Users\\root\\.kestreldock\\releases\\current');
    assert.equal(plan.serviceUnitPath, 'C:\\Users\\root\\.kestreldock\\releases\\run-kdk-serve.ps1');
    assert.ok(plan.restartMechanism.includes('Start-ScheduledTask'));

    const launcher = adapter.renderServiceDefinition(profile, {
      nodeExecutable: 'D:\\Program Files\\nodejs\\node.exe',
      host: '100.84.233.90',
      port: 8790,
      allowWorkspace: 'C:\\Users\\root\\workspace',
    });
    assert.ok(launcher.includes("$env:PYTHONUTF8 = '1'"));
    assert.ok(launcher.includes('D:\\Program Files\\nodejs\\node.exe'));
    assert.ok(launcher.includes('--host\', \'100.84.233.90'));
    assert.ok(launcher.includes('kdk-serve.log'));
    assert.ok(launcher.includes('Wait-PortFree'));
    assert.ok(launcher.includes('.stop-serve'));
    assert.ok(launcher.includes('$code -eq 42'));
    assert.ok(launcher.includes('[kdk-watchdog]'));

    // Rejects mismatched Linux artifact
    assert.throws(
      () =>
        selectDeploymentPlatformAdapter(profile, {
          artifact: { ...artifact, platform: 'linux' },
          capabilitySnapshot: snapshot,
        }),
      /artifact_platform_mismatch/,
    );
  });

  it('allows windows_scheduled_task as base_adapter in CustomDeploymentStrategyV1', () => {
    const strategy = CustomDeploymentStrategyV1Schema.parse({
      schema_version: 1,
      id: 'win-stable-rollout',
      version: '1.0.0',
      owner: { scope: 'platform' },
      base_adapter: 'windows_scheduled_task',
      description: 'Controlled rollout for Windows Scheduled Task compute nodes',
      status: 'draft',
      declared_permissions: ['deploy', 'read_health'],
      sandboxed: true,
      invariants: {
        require_node_authorization: true,
        require_artifact_sha256: true,
        require_health_gate: true,
        require_auto_rollback: true,
        require_audit: true,
      },
      overrides: {
        health_check_timeout_sec: 30,
        health_check_retries: 3,
        pre_activate_hooks: ['verify_node_runtime_version'],
        post_activate_hooks: ['verify_health_endpoint'],
      },
      secret_refs: [],
    });
    assert.equal(strategy.base_adapter, 'windows_scheduled_task');
  });
});
