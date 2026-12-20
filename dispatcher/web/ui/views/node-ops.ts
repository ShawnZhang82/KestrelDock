/**
 * Phase 2 — Enhanced Node Control Plane UI module.
 * Adds Fleet Health Summary bar, per-node Circuit Breaker manual reset,
 * Dry-Run Fleet Sync Plan viewer (preserving mac-m5 dev exclusion),
 * Federated Capability Snapshot viewer, and interactive Placement Matcher.
 */
export function renderNodeControlPlaneClientScript(): string {
  return `
    // ---- Phase 2: Enhanced Node Control Plane ----
    const nodeOpsState = {
      subTab: 'health', // 'health' | 'sync' | 'capabilities' | 'matcher'
      verifyReport: null,
      syncPlan: null,
      federatedCaps: null,
      matchResult: null,
      banner: null,
    };

    async function refreshNodeOpsPanel(forceRefresh) {
      try {
        const [verifyRes, planRes] = await Promise.all([
          kdkFetch('/api/fleet/verify' + (forceRefresh ? '?refresh=1' : '')),
          kdkFetch('/api/fleet/sync/plan').catch(() => null),
        ]);
        nodeOpsState.verifyReport = verifyRes;
        nodeOpsState.syncPlan = planRes && planRes.plan ? planRes.plan : null;
        renderNodeOpsPanel();
      } catch (err) {
        nodeOpsState.banner = { kind: 'err', text: String(err.message || err) };
        renderNodeOpsPanel();
      }
    }

    async function loadFederatedCapabilitiesForNodeOps() {
      try {
        nodeOpsState.federatedCaps = await kdkFetch('/api/capabilities/federated');
      } catch (err) {
        nodeOpsState.banner = { kind: 'err', text: String(err.message || err) };
      }
      renderNodeOpsPanel();
    }

    function renderNodeOpsPanel() {
      const host = document.getElementById('nodesFleetOpsPanel');
      if (!host) return;
      host.replaceChildren();

      const rep = nodeOpsState.verifyReport;
      const strip = kdkEl('div', { class: 'fleet-summary-strip' },
        kdkEl('strong', {}, state.lang === 'zh' ? '集群控制面' : 'Fleet Control Plane'),
        rep
          ? kdkEl('span', { class: 'badge ' + (rep.ok ? 'ok' : 'warn') },
              'Healthy ' + rep.healthy_count + '/' + (rep.healthy_count + rep.unhealthy_count))
          : kdkEl('span', { class: 'badge' }, 'Loading...'),
        rep && rep.version_mismatches && rep.version_mismatches.length
          ? kdkEl('span', { class: 'badge warn' }, 'Version drift: ' + rep.version_mismatches.map((m) => m.node_id + '(' + m.actual + ')').join(', '))
          : (rep ? kdkEl('span', { class: 'badge ok' }, 'Hub v' + rep.hub_version) : null),
        kdkEl('div', { class: 'cp-actions', style: 'margin-left:auto;' },
          kdkEl('button', { type: 'button', onclick: () => refreshNodeOpsPanel(true) }, state.lang === 'zh' ? '全网健康巡检' : 'Verify Fleet'),
          kdkEl('button', {
            type: 'button',
            onclick: () => { nodeOpsState.subTab = 'sync'; refreshNodeOpsPanel(false); },
          }, state.lang === 'zh' ? '同步计划 (Dry-Run)' : 'Sync Plan'),
          kdkEl('button', {
            type: 'button',
            onclick: () => { nodeOpsState.subTab = 'capabilities'; loadFederatedCapabilitiesForNodeOps(); },
          }, state.lang === 'zh' ? '能力画像' : 'Capabilities'),
          kdkEl('button', {
            type: 'button',
            onclick: () => { nodeOpsState.subTab = 'matcher'; renderNodeOpsPanel(); },
          }, state.lang === 'zh' ? '路由匹配诊断' : 'Placement Matcher'),
        ),
      );
      host.appendChild(strip);

      host.appendChild(kdkRenderTabs([
        { id: 'health', label: state.lang === 'zh' ? '健康与熔断器' : 'Health & Circuits' },
        { id: 'sync', label: state.lang === 'zh' ? 'Fleet 同步计划' : 'Fleet Sync Plan' },
        { id: 'capabilities', label: state.lang === 'zh' ? '算力能力快照' : 'Capability Snapshots' },
        { id: 'matcher', label: state.lang === 'zh' ? '能力匹配诊断' : 'Placement Matcher' },
      ], nodeOpsState.subTab, (next) => {
        nodeOpsState.subTab = next;
        if (next === 'capabilities' && !nodeOpsState.federatedCaps) loadFederatedCapabilitiesForNodeOps();
        else renderNodeOpsPanel();
      }, 'Node Control Plane Tabs'));

      if (nodeOpsState.banner) {
        host.appendChild(kdkBanner(nodeOpsState.banner.kind, nodeOpsState.banner.text));
      }

      if (nodeOpsState.subTab === 'health') {
        const nodes = (rep && rep.nodes) || [];
        if (!nodes.length) {
          host.appendChild(kdkEl('div', { class: 'empty' }, 'Click Verify Fleet to probe all registered nodes.'));
          return;
        }
        const grid = kdkEl('div', { class: 'cp-grid-2' });
        for (const n of nodes) {
          grid.appendChild(kdkEl('div', { class: 'cp-card' },
            kdkEl('div', { class: 'cp-card-title' },
              kdkEl('span', {}, n.id + (n.edition ? ' [' + n.edition + ']' : '')),
              kdkEl('span', { class: 'badge ' + (n.online ? 'ok' : 'err') }, n.online ? 'online' : 'offline'),
            ),
            kdkEl('dl', { class: 'cp-kv' },
              kdkEl('dt', {}, 'Version'), kdkEl('dd', {}, n.version || 'unknown'),
              kdkEl('dt', {}, 'Latency'), kdkEl('dd', {}, n.latency_ms !== null && n.latency_ms !== undefined ? (n.latency_ms + ' ms') : '-'),
              kdkEl('dt', {}, 'Trust Zone'), kdkEl('dd', {}, n.trust_zone + (n.readonly_only ? ' (readonly)' : '')),
              kdkEl('dt', {}, 'Circuit'), kdkEl('dd', {}, n.circuit_state || 'closed'),
              n.error ? kdkEl('dt', {}, 'Error') : null,
              n.error ? kdkEl('dd', {}, n.error) : null,
            ),
            n.kind === 'remote'
              ? kdkEl('div', { class: 'cp-actions', style: 'margin-top:8px;' },
                  kdkEl('button', {
                    type: 'button',
                    onclick: async () => {
                      try {
                        await kdkFetch('/api/nodes/' + encodeURIComponent(n.id) + '/circuit-reset', { method: 'POST' });
                        nodeOpsState.banner = { kind: 'ok', text: 'Circuit reset to closed for ' + n.id };
                        await refreshNodeOpsPanel(true);
                      } catch (err) {
                        nodeOpsState.banner = { kind: 'err', text: String(err.message || err) };
                        renderNodeOpsPanel();
                      }
                    },
                  }, state.lang === 'zh' ? '复位熔断器并重测' : 'Reset Circuit & Re-probe'),
                )
              : null,
          ));
        }
        host.appendChild(grid);
        return;
      }

      if (nodeOpsState.subTab === 'sync') {
        const plan = nodeOpsState.syncPlan;
        if (!plan) {
          host.appendChild(kdkEl('div', { class: 'empty' }, 'No sync plan loaded yet.'));
          return;
        }
        const card = kdkEl('div', { class: 'cp-card' },
          kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, state.lang === 'zh' ? 'Dry-Run 同步目标（默认保护开发节点 mac-m5）' : 'Dry-Run Rollout Plan (mac-m5 / dev nodes protected by default)'),
            kdkEl('span', { class: 'badge accent' }, 'ref: ' + plan.ref),
          ),
          kdkEl('div', { style: 'font-size:12px;margin-bottom:8px;' },
            'Eligible targets (' + plan.targets.length + '): ' + (plan.targets.map((t) => t.node_id).join(', ') || 'none'),
          ),
          kdkEl('div', { style: 'font-size:12px;color:var(--muted);' },
            'Skipped (' + plan.skipped.length + '): ' + (plan.skipped.map((s) => s.node_id + ' [' + s.reason_code + ']').join(', ') || 'none'),
          ),
        );
        host.appendChild(card);
        return;
      }

      if (nodeOpsState.subTab === 'capabilities') {
        host.appendChild(kdkEl('pre', { class: 'session-transcript', style: 'max-height:360px;' },
          nodeOpsState.federatedCaps ? JSON.stringify(nodeOpsState.federatedCaps, null, 2) : 'Loading federated capability snapshots...',
        ));
        return;
      }

      // Placement Matcher tab
      const keyInp = kdkEl('input', { id: 'nodeMatchKey', type: 'text', value: 'platform.os', placeholder: 'e.g. gpu.present or platform.os' });
      const opSel = kdkEl('select', { id: 'nodeMatchOp' },
        kdkEl('option', { value: 'equals' }, 'equals'),
        kdkEl('option', { value: 'exists' }, 'exists'),
        kdkEl('option', { value: 'gte' }, 'gte'),
        kdkEl('option', { value: 'in' }, 'in'),
      );
      const valInp = kdkEl('input', { id: 'nodeMatchVal', type: 'text', value: 'linux', placeholder: 'e.g. linux or true' });
      const outPre = kdkEl('pre', { class: 'session-transcript', style: 'min-height:120px;' },
        nodeOpsState.matchResult ? JSON.stringify(nodeOpsState.matchResult, null, 2) : 'Enter a hard capability requirement and run placement match.',
      );

      host.appendChild(kdkEl('div', { class: 'cp-card' },
        kdkEl('div', { class: 'cp-form-stack' },
          kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'nodeMatchKey' }, 'Capability Key'), keyInp),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'nodeMatchOp' }, 'Operator'), opSel),
          ),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'nodeMatchVal' }, 'Expected Value'), valInp),
          kdkEl('div', { class: 'cp-actions' },
            kdkEl('button', {
              type: 'button',
              class: 'primary',
              onclick: async () => {
                let parsedVal = valInp.value.trim();
                if (parsedVal === 'true') parsedVal = true;
                else if (parsedVal === 'false') parsedVal = false;
                else if (parsedVal !== '' && !Number.isNaN(Number(parsedVal))) parsedVal = Number(parsedVal);
                try {
                  nodeOpsState.matchResult = await kdkFetch('/api/capabilities/match', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      requirements: {
                        schemaVersion: 1,
                        hardRequirements: [
                          {
                            key: keyInp.value.trim(),
                            operator: opSel.value,
                            ...(opSel.value === 'exists' ? {} : { value: parsedVal }),
                            unit: 'none',
                            minimumEvidenceState: 'declared',
                          },
                        ],
                        softPreferences: [],
                      },
                    }),
                  });
                } catch (err) {
                  nodeOpsState.matchResult = { error: String(err.message || err) };
                }
                outPre.textContent = JSON.stringify(nodeOpsState.matchResult, null, 2);
              },
            }, state.lang === 'zh' ? '执行节点匹配诊断' : 'Run Placement Match'),
          ),
          outPre,
        ),
      ));
    }
  `;
}
