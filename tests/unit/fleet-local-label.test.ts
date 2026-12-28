import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFleetHealthVerification, buildHubFleetContextView } from '../../dispatcher/core/fleet-ops.js';
import { getDefaultEditionProfile } from '../../dispatcher/core/edition-profile.js';

test('local node label does not claim (Hub) on a non-Hub node', () => {
  const ctx = buildHubFleetContextView({
    selectedNodeId: 'all',
    localNodeId: 'mac-m5',
    localEdition: getDefaultEditionProfile('pro'),
    localPressure: 'normal',
    localProcessMemory: {} as never,
    localResourceProfile: {} as never,
    localWorkerHealth: null as never,
    localCapabilitySnapshot: null,
    remoteProbes: [],
  });
  assert.ok(ctx);
  assert.equal(ctx.nodes[0]?.kind, 'local');
  assert.equal(ctx.nodes[0]?.label, 'mac-m5');

  const report = buildFleetHealthVerification({
    hubNodeId: 'mac-m5',
    localEdition: getDefaultEditionProfile('pro'),
    localPressure: 'normal',
    remoteProbes: [],
  });
  assert.equal(report.nodes[0]?.kind, 'local');
  assert.equal(report.nodes[0]?.label, 'mac-m5');
});
