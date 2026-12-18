import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

describe('P11.6 Agent release audit events', () => {
  let root: string;
  let store: StateStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-agent-registry-audit-'));
    store = new StateStore(path.join(root, 'state.sqlite'), path.join(root, 'runs'));
  });

  afterEach(async () => {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('persists immutable release lifecycle actions with cursor pagination and redaction', () => {
    const actions = [
      ['release_registered', 'web_api', '1.0.0', '1.1.0', { role: 'coding/scout' }],
      ['version_activated', 'mcp_client', '1.0.0', '1.1.0', { allowDeprecated: false }],
      ['version_rolled_back', 'local_operator', '1.1.0', '1.0.0', { allowDeprecated: false }],
      ['rollout_changed', 'web_api', '1.0.0', '1.1.0', { strategy: 'percentage', candidateVersion: '1.1.0', percentage: 20, allowlistCount: null }],
      ['version_deprecated', 'mcp_client', '1.1.0', '1.1.0', { role: 'coding/scout' }],
    ] as const;
    for (const [action, actor, fromVersion, toVersion, payload] of actions) {
      store.appendAgentRegistryEvent({
        agentId: 'research_agent',
        action,
        actor,
        fromVersion,
        toVersion,
        reason: `audit ${action}`,
        payload: { ...payload, api_key: 'must-not-persist-secret' },
      });
    }

    const first = store.getAgentRegistryEvents('research_agent', 2, 0);
    assert.equal(first.events.length, 2);
    assert.equal(first.has_more, true);
    assert.equal(first.events[0]?.action, 'release_registered');
    const second = store.getAgentRegistryEvents('research_agent', 2, first.next_after_id);
    assert.equal(second.events.length, 2);
    assert.equal(second.has_more, true);
    const third = store.getAgentRegistryEvents('research_agent', 2, second.next_after_id);
    assert.equal(third.events.length, 1);
    assert.equal(third.has_more, false);
    assert.equal(third.events[0]?.action, 'version_deprecated');
    const rollout = [...first.events, ...second.events, ...third.events].find((event) => event.action === 'rollout_changed');
    assert.equal(rollout?.payload['percentage'], 20);
    assert.ok(!JSON.stringify([first, second, third]).includes('must-not-persist-secret'));
  });

  it('rejects unsafe Agent identifiers in registry audit writes and reads', () => {
    assert.throws(() => store.appendAgentRegistryEvent({
      agentId: '../escape', action: 'release_registered', actor: 'local_operator',
    }));
    assert.throws(() => store.getAgentRegistryEvents('../escape'));
  });
});
