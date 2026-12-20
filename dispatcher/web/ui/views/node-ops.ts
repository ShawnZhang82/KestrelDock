/**
 * Phase 2 + Dynamic Release Updater — Enhanced Node Control Plane UI module.
 * Adds Fleet Health Summary bar, per-node Circuit Breaker manual reset,
 * GitHub Latest Release checker + one-click manual upgrade (Hub & online nodes),
 * Dry-Run Fleet Sync Plan viewer (preserving dev-node exclusion),
 * Federated Capability Snapshot viewer, and interactive Placement Matcher.
 */
export function renderNodeControlPlaneClientScript(): string {
  return `
    // ---- Phase 2 + Release Updater: Enhanced Node Control Plane ----
    const nodeOpsState = {
      subTab: 'health', // 'health' | 'upgrade' | 'sync' | 'capabilities' | 'matcher'
      verifyReport: null,
      syncPlan: null,
      federatedCaps: null,
      matchResult: null,
      releaseInfo: null,
      upgradePlan: null,
      upgradeJob: null,
      upgradeForce: false,
      upgradePollTimer: null,
      banner: null,
    };

    async function checkGitHubReleaseBadge(forceRefresh) {
      try {
        const res = await kdkFetch('/api/system/release/check' + (forceRefresh ? '?refresh=1' : ''));
        nodeOpsState.releaseInfo = res && res.release ? res.release : null;
        const badge = document.getElementById('releaseUpdateBadge');
        if (badge && nodeOpsState.releaseInfo) {
          const r = nodeOpsState.releaseInfo;
          if (r.update_available && r.latest_tag) {
            badge.textContent = '⬆ ' + r.latest_tag + (state.lang === 'zh' ? ' 新版本可用' : ' available');
            badge.hidden = false;
          } else {
            badge.hidden = true;
          }
        }
        if (state.viewMode === 'nodes') renderNodeOpsPanel();
      } catch {
        // Non-fatal in offline/air-gapped environments
      }
    }

    const releaseBadgeBtn = document.getElementById('releaseUpdateBadge');
    if (releaseBadgeBtn) {
      releaseBadgeBtn.addEventListener('click', () => {
        nodeOpsState.subTab = 'upgrade';
        switchView('nodes');
        loadReleaseUpgradeData(true);
      });
    }

    async function loadReleaseUpgradeData(forceRefresh) {
      try {
        const [relRes, jobRes, planRes] = await Promise.all([
          kdkFetch('/api/system/release/check' + (forceRefresh ? '?refresh=1' : '')),
          kdkFetch('/api/system/upgrade/status').catch(() => ({ job: null })),
          kdkFetch('/api/system/upgrade', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope: 'all', dry_run: true, force: nodeOpsState.upgradeForce }),
          }).catch(() => ({ plan: null })),
        ]);
        nodeOpsState.releaseInfo = relRes && relRes.release ? relRes.release : null;
        nodeOpsState.upgradeJob = jobRes && jobRes.job ? jobRes.job : null;
        nodeOpsState.upgradePlan = planRes && planRes.plan ? planRes.plan : null;
        scheduleUpgradePollIfRunning();
        renderNodeOpsPanel();
      } catch (err) {
        nodeOpsState.banner = { kind: 'err', text: String(err.message || err) };
        renderNodeOpsPanel();
      }
    }

    function scheduleUpgradePollIfRunning() {
      if (nodeOpsState.upgradePollTimer) {
        clearTimeout(nodeOpsState.upgradePollTimer);
        nodeOpsState.upgradePollTimer = null;
      }
      if (nodeOpsState.upgradeJob && nodeOpsState.upgradeJob.state === 'running') {
        nodeOpsState.upgradePollTimer = setTimeout(async () => {
          try {
            const jobRes = await kdkFetch('/api/system/upgrade/status');
            nodeOpsState.upgradeJob = jobRes && jobRes.job ? jobRes.job : null;
            renderNodeOpsPanel();
            scheduleUpgradePollIfRunning();
          } catch {}
        }, 2000);
      }
    }

    async function triggerManualUpgrade(scope) {
      const targetTag = (nodeOpsState.releaseInfo && nodeOpsState.releaseInfo.latest_tag) || '';
      const scopeLabel = scope === 'all' ? 'Hub + Online Nodes' : (scope === 'hub' ? 'Hub Only' : 'Online Nodes');
      const promptText = state.lang === 'zh'
        ? ('确认执行手动升级？\\n范围：' + scopeLabel + '\\n目标版本：' + (targetTag || '最新') + '\\n（开发节点如 mac-m5 将保持排除，Hub 升级前会自动备份 SQLite 与配置）')
        : ('Confirm manual upgrade?\\nScope: ' + scopeLabel + '\\nTarget: ' + (targetTag || 'latest') + '\\n(Development nodes remain excluded; Hub creates an automatic pre-upgrade backup.)');
      if (!confirm(promptText)) return;
      try {
        const res = await kdkFetch('/api/system/upgrade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope,
            ...(targetTag ? { target_tag: targetTag } : {}),
            force: nodeOpsState.upgradeForce,
            confirm: true,
          }),
        });
        nodeOpsState.upgradeJob = res && res.job ? res.job : null;
        nodeOpsState.banner = { kind: 'info', text: 'Upgrade job started: ' + (nodeOpsState.upgradeJob && nodeOpsState.upgradeJob.job_id) };
        scheduleUpgradePollIfRunning();
        renderNodeOpsPanel();
      } catch (err) {
        nodeOpsState.banner = { kind: 'err', text: String(err.message || err) };
        renderNodeOpsPanel();
      }
    }

    async function refreshNodeOpsPanel(forceRefresh) {
      try {
        const [verifyRes, planRes] = await Promise.all([
          kdkFetch('/api/fleet/verify' + (forceRefresh ? '?refresh=1' : '')),
          kdkFetch('/api/fleet/sync/plan').catch(() => null),
        ]);
        nodeOpsState.verifyReport = verifyRes;
        nodeOpsState.syncPlan = planRes && planRes.plan ? planRes.plan : null;
        if (nodeOpsState.subTab === 'upgrade') {
          await loadReleaseUpgradeData(forceRefresh);
          return;
        }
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
      const rel = nodeOpsState.releaseInfo;
      const strip = kdkEl('div', { class: 'fleet-summary-strip' },
        kdkEl('strong', {}, state.lang === 'zh' ? '集群控制面' : 'Fleet Control Plane'),
        rep
          ? kdkEl('span', { class: 'badge ' + (rep.ok ? 'ok' : 'warn') },
              'Healthy ' + rep.healthy_count + '/' + (rep.healthy_count + rep.unhealthy_count))
          : kdkEl('span', { class: 'badge' }, 'Loading...'),
        rep && rep.version_mismatches && rep.version_mismatches.length
          ? kdkEl('span', { class: 'badge warn' }, 'Version drift: ' + rep.version_mismatches.map((m) => m.node_id + '(' + m.actual + ')').join(', '))
          : (rep ? kdkEl('span', { class: 'badge ok' }, 'Hub v' + rep.hub_version) : null),
        rel && rel.update_available && rel.latest_tag
          ? kdkEl('span', { class: 'badge accent' }, 'GitHub: ' + rel.latest_tag + ' ⬆')
          : null,
        kdkEl('div', { class: 'cp-actions', style: 'margin-left:auto;' },
          kdkEl('button', { type: 'button', onclick: () => refreshNodeOpsPanel(true) }, state.lang === 'zh' ? '全网健康巡检' : 'Verify Fleet'),
          kdkEl('button', {
            type: 'button',
            class: rel && rel.update_available ? 'primary' : '',
            onclick: () => { nodeOpsState.subTab = 'upgrade'; loadReleaseUpgradeData(true); },
          }, state.lang === 'zh' ? '检查版本与升级' : 'Check Release & Upgrade'),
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
        { id: 'upgrade', label: (state.lang === 'zh' ? '版本检查与升级' : 'Release & Upgrade') + (rel && rel.update_available ? ' ●' : '') },
        { id: 'sync', label: state.lang === 'zh' ? 'Fleet 同步计划' : 'Fleet Sync Plan' },
        { id: 'capabilities', label: state.lang === 'zh' ? '算力能力快照' : 'Capability Snapshots' },
        { id: 'matcher', label: state.lang === 'zh' ? '能力匹配诊断' : 'Placement Matcher' },
      ], nodeOpsState.subTab, (next) => {
        nodeOpsState.subTab = next;
        if (next === 'upgrade') loadReleaseUpgradeData(false);
        else if (next === 'capabilities' && !nodeOpsState.federatedCaps) loadFederatedCapabilitiesForNodeOps();
        else renderNodeOpsPanel();
      }, 'Node Control Plane Tabs'));

      if (nodeOpsState.banner) {
        host.appendChild(kdkBanner(nodeOpsState.banner.kind, nodeOpsState.banner.text));
      }

      if (nodeOpsState.subTab === 'upgrade') {
        const relCard = kdkEl('div', { class: 'cp-card', style: 'margin-bottom:12px;' });
        relCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, state.lang === 'zh' ? 'GitHub 最新版本检查与手动升级' : 'GitHub Release Checker & Manual Upgrade'),
          rel
            ? kdkEl('span', { class: 'badge ' + (rel.error ? 'err' : (rel.update_available ? 'accent' : 'ok')) },
                rel.error ? 'Check Failed' : (rel.update_available ? ('Update Available: ' + rel.latest_tag) : ('Up to Date (v' + rel.current_version + ')')))
            : kdkEl('span', { class: 'badge' }, 'Not checked'),
        ));

        if (rel) {
          const kv = kdkEl('dl', { class: 'cp-kv', style: 'margin-bottom:10px;' },
            kdkEl('dt', {}, 'Repository'), kdkEl('dd', {}, rel.repo),
            kdkEl('dt', {}, 'Current Hub'), kdkEl('dd', {}, 'v' + rel.current_version),
            kdkEl('dt', {}, 'Latest GitHub'), kdkEl('dd', {},
              rel.release_url && rel.latest_tag
                ? kdkEl('a', { href: rel.release_url, target: '_blank', rel: 'noopener', style: 'color:var(--accent);' }, rel.latest_tag + (rel.published_at ? ' (' + rel.published_at.slice(0, 10) + ')' : ''))
                : (rel.latest_tag || rel.error || '-'),
            ),
          );
          relCard.appendChild(kv);
          if (rel.release_notes) {
            relCard.appendChild(kdkEl('details', { style: 'margin-bottom:10px;' },
              kdkEl('summary', { style: 'cursor:pointer;font-size:12px;color:var(--muted);' }, state.lang === 'zh' ? '查看发布说明 (Release Notes)' : 'View Release Notes'),
              kdkEl('pre', { class: 'session-transcript' }, rel.release_notes),
            ));
          }
        }

        const forceChk = kdkEl('input', {
          id: 'upgradeForceChk',
          type: 'checkbox',
          checked: nodeOpsState.upgradeForce,
          onchange: (ev) => {
            nodeOpsState.upgradeForce = Boolean(ev.target && ev.target.checked);
            loadReleaseUpgradeData(false);
          },
        });
        const isRunning = Boolean(nodeOpsState.upgradeJob && nodeOpsState.upgradeJob.state === 'running');
        relCard.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-bottom:8px;' },
          kdkEl('button', { type: 'button', onclick: () => loadReleaseUpgradeData(true) }, state.lang === 'zh' ? '刷新 GitHub 与在线节点' : 'Check GitHub & Probe Nodes'),
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            disabled: isRunning,
            onclick: () => triggerManualUpgrade('nodes'),
          }, state.lang === 'zh' ? '⬆ 升级所有在线可部署节点' : '⬆ Upgrade Online Nodes'),
          kdkEl('button', {
            type: 'button',
            disabled: isRunning,
            onclick: () => triggerManualUpgrade('hub'),
          }, state.lang === 'zh' ? '升级本机 Hub' : 'Upgrade Hub Only'),
          kdkEl('button', {
            type: 'button',
            disabled: isRunning,
            onclick: () => triggerManualUpgrade('all'),
          }, state.lang === 'zh' ? '升级 Hub + 全网在线节点' : 'Upgrade Hub + Online Nodes'),
        ));
        relCard.appendChild(kdkEl('label', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);' },
          forceChk,
          state.lang === 'zh' ? '强制重装（即使版本号一致）' : 'Force reinstall even when version already matches',
        ));
        host.appendChild(relCard);

        // Dynamic Online Upgrade Plan table
        if (nodeOpsState.upgradePlan && Array.isArray(nodeOpsState.upgradePlan.nodes)) {
          const p = nodeOpsState.upgradePlan;
          const planCard = kdkEl('div', { class: 'cp-card', style: 'margin-bottom:12px;' });
          planCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, state.lang === 'zh'
              ? ('动态在线节点探测计划（待升级 ' + p.eligible_node_count + ' / 跳过 ' + p.skipped_node_count + '）')
              : ('Dynamic Online Node Plan (' + p.eligible_node_count + ' eligible / ' + p.skipped_node_count + ' skipped)')),
            kdkEl('span', { class: 'badge accent' }, 'Target: ' + (p.target_tag || '-')),
          ));
          const list = kdkEl('div', { style: 'display:grid;gap:6px;' });
          for (const n of p.nodes) {
            list.appendChild(kdkEl('div', { class: 'wf-stage-card' },
              kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
                kdkEl('span', {}, n.node_id + ' · ' + (n.online ? 'online' : 'offline') + ' · v' + (n.current_version || '?')),
                kdkEl('span', { class: 'badge ' + (n.action === 'upgrade' ? 'ok' : 'warn') }, n.action === 'upgrade' ? 'UPGRADE' : ('SKIP: ' + n.reason_code)),
              ),
              kdkEl('div', { style: 'font-size:11.5px;color:var(--muted);' }, n.reason),
            ));
          }
          planCard.appendChild(list);
          host.appendChild(planCard);
        }

        // Live Upgrade Job Progress
        if (nodeOpsState.upgradeJob && nodeOpsState.upgradeJob.job_id) {
          const j = nodeOpsState.upgradeJob;
          const jobCard = kdkEl('div', { class: 'cp-card' });
          jobCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, 'Upgrade Job: ' + j.job_id + ' (' + (j.target_tag || '-') + ')'),
            kdkEl('span', { class: 'badge ' + (j.state === 'succeeded' ? 'ok' : (j.state === 'failed' ? 'err' : 'accent')) }, j.state + (j.current_step ? ' · ' + j.current_step : '')),
          ));
          if (j.hub_result) {
            jobCard.appendChild(kdkEl('div', { style: 'font-size:12px;margin-bottom:6px;' },
              'Hub: [' + j.hub_result.status + '] ' + j.hub_result.message,
            ));
          }
          for (const nr of (j.node_results || [])) {
            jobCard.appendChild(kdkEl('div', { style: 'font-size:12px;margin-bottom:4px;' },
              nr.node_id + ': [' + nr.status + '] ' + nr.message,
            ));
          }
          if (Array.isArray(j.logs) && j.logs.length) {
            jobCard.appendChild(kdkEl('pre', { class: 'session-transcript' }, j.logs.join('\\n')));
          }
          host.appendChild(jobCard);
        }
        return;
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
            kdkEl('span', {}, state.lang === 'zh' ? 'Dry-Run 同步目标（默认保护开发节点）' : 'Dry-Run Rollout Plan (development nodes protected by default)'),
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
