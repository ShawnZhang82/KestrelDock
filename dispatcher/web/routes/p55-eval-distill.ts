import { assertWorkspaceAllowed, PolicyViolationError } from '../../core/policy.js';
import { parseFederatedRunId } from '../../core/node-federation.js';
import { distillThreadToWorkflowDraft } from '../../core/agent-workflow-distiller.js';
import {
  captureGoldenEvalCaseFromThread,
  compareGoldenEvalRuns,
  GoldenEvalStore,
  runGoldenEvalSuite,
  type GoldenEvalRunReport,
} from '../../core/golden-eval-harness.js';
import {
  buildTaskTraceTimeline,
  computeReworkCostLedger,
} from '../../core/trace-cost-analytics.js';
import {
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
  type WebRouteContext,
} from '../http.js';

function extractTokensFromMetricsJson(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const m = JSON.parse(raw) as Record<string, unknown>;
    const direct = m['totalTokens'] ?? m['total_tokens'] ?? m['tokensUsed'] ?? m['tokens_used'];
    if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct;
    const p = typeof m['promptTokens'] === 'number' ? m['promptTokens'] : (typeof m['prompt_tokens'] === 'number' ? m['prompt_tokens'] : 0);
    const c = typeof m['completionTokens'] === 'number' ? m['completionTokens'] : (typeof m['completion_tokens'] === 'number' ? m['completion_tokens'] : 0);
    return p + c;
  } catch {
    return 0;
  }
}

function getEffectiveAllowedWorkspaces(dispatcher: WebRouteContext['dispatcher']): string[] {
  const rawAllowed = dispatcher.config?.security?.allowedWorkspaces ?? [];
  if (rawAllowed.length === 0) return [];
  const paths = dispatcher.config?.paths;
  return paths
    ? Array.from(new Set([...rawAllowed, paths.workspacesDir, paths.projectsDir, paths.outputsDir]))
    : rawAllowed;
}

export async function handleP55EvalDistillRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, pathname, apiPrincipal, dispatcher } = ctx;
  const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
  const evalStore = new GoldenEvalStore(dispatcher.config.paths.userDataDir, tenantId);
  const allowedWorkspaces = getEffectiveAllowedWorkspaces(dispatcher);

  // ---- P55.1: Golden Eval Suites & A/B Comparison ----

  if ((method === 'GET' || method === 'HEAD') && pathname === '/api/evals/suites') {
    sendJson(res, 200, { suites: evalStore.listSuites() });
    return true;
  }

  if (method === 'POST' && pathname === '/api/evals/suites') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const rawCases = Array.isArray(body['cases']) ? (body['cases'] as Array<Record<string, unknown>>) : [];
      for (const c of rawCases) {
        if (typeof c?.['workspaceFixture'] === 'string' && c['workspaceFixture'].trim()) {
          assertWorkspaceAllowed(c['workspaceFixture'].trim(), allowedWorkspaces);
        }
      }
      const suite = evalStore.saveSuite(body);
      sendJson(res, 200, { suite });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'invalid_eval_suite', message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }

  const captureMatch = pathname.match(/^\/api\/evals\/suites\/([^/]+)\/capture-thread$/);
  if (method === 'POST' && captureMatch?.[1]) {
    const suiteId = safeDecodePathSegment(captureMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const threadId = typeof body['thread_id'] === 'string'
      ? body['thread_id'].trim()
      : (typeof body['threadId'] === 'string' ? body['threadId'].trim() : '');
    if (!threadId) {
      sendJson(res, 400, { error: { code: 'invalid_thread_id', message: 'thread_id is required' } });
      return true;
    }
    try {
      const messages = dispatcher.agentTeams.listChatMessages(threadId, tenantId, 200);
      const evalCase = captureGoldenEvalCaseFromThread({
        threadId,
        messages,
        caseId: typeof body['case_id'] === 'string' ? body['case_id'] : (typeof body['caseId'] === 'string' ? body['caseId'] : undefined),
        title: typeof body['title'] === 'string' ? body['title'] : undefined,
        mustContain: Array.isArray(body['must_contain']) ? body['must_contain'].map(String) : undefined,
      });
      const existing = evalStore.getSuite(suiteId) ?? {
        schemaVersion: 1 as const,
        suiteId,
        name: typeof body['suite_name'] === 'string' && body['suite_name'].trim() ? body['suite_name'].trim() : suiteId,
        description: '',
        cases: [],
      };
      const nextCases = existing.cases.filter((c) => c.caseId !== evalCase.caseId).concat(evalCase);
      const suite = evalStore.saveSuite({ ...existing, cases: nextCases });
      sendJson(res, 200, { suite, capturedCase: evalCase });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'capture_eval_failed', message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }

  const runsListMatch = pathname.match(/^\/api\/evals\/suites\/([^/]+)\/runs$/);
  if ((method === 'GET' || method === 'HEAD') && runsListMatch?.[1]) {
    const suiteId = safeDecodePathSegment(runsListMatch[1]);
    const runs = evalStore.listRunReports(suiteId, 20);
    sendJson(res, 200, { suiteId, runs });
    return true;
  }

  const runSuiteMatch = pathname.match(/^\/api\/evals\/suites\/([^/]+)\/run$/);
  if (method === 'POST' && runSuiteMatch?.[1]) {
    const suiteId = safeDecodePathSegment(runSuiteMatch[1]);
    let suite;
    try {
      suite = evalStore.getSuite(suiteId);
    } catch (err) {
      sendJson(res, 400, { error: { code: 'invalid_eval_suite_id', message: err instanceof Error ? err.message : String(err) } });
      return true;
    }
    if (!suite) {
      sendJson(res, 404, { error: { code: 'eval_suite_not_found', message: `Eval suite not found: ${suiteId}` } });
      return true;
    }
    if (suite.cases.length === 0) {
      sendJson(res, 400, { error: { code: 'empty_eval_suite', message: 'Eval suite has no cases to execute' } });
      return true;
    }
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const label = typeof body['label'] === 'string' && body['label'].trim() ? body['label'].trim().slice(0, 80) : 'candidate';
    const maxCases = Math.min(20, Math.max(1, typeof body['max_cases'] === 'number' ? Math.floor(body['max_cases']) : 10));
    const waitSeconds = Math.min(180, Math.max(5, typeof body['wait_seconds'] === 'number' ? Math.floor(body['wait_seconds']) : 60));
    const targetNode = typeof body['target_node'] === 'string' && body['target_node'].trim() ? body['target_node'].trim() : undefined;
    const compareToRunId = typeof body['compare_to_run_id'] === 'string' ? body['compare_to_run_id'].trim() : '';
    const prevRuns = evalStore.listRunReports(suiteId, 20);
    const baselineReport = compareToRunId
      ? prevRuns.find((r) => r.runId === compareToRunId) ?? null
      : (prevRuns[0] ?? null);

    try {
      const slicedSuite = { ...suite, cases: suite.cases.slice(0, maxCases) };
      const report = await runGoldenEvalSuite(
        slicedSuite,
        async (evalCase) => {
          const startedAt = Date.now();
          let validatedWorkspace: string | null = null;
          if (evalCase.workspaceFixture && evalCase.workspaceFixture.trim()) {
            try {
              assertWorkspaceAllowed(evalCase.workspaceFixture.trim(), allowedWorkspaces);
              validatedWorkspace = evalCase.workspaceFixture.trim();
            } catch (err) {
              return {
                outputText: err instanceof Error ? err.message : String(err),
                durationMs: Date.now() - startedAt,
                tokensUsed: 0,
                workspaceDir: null,
                status: 'failed',
              };
            }
          }
          if (evalCase.targetKind === 'team') {
            try {
              const teamRun = await dispatcher.agentTeams.runTeamTask(evalCase.targetId, {
                prompt: evalCase.prompt,
                ...(validatedWorkspace ? { workspace: validatedWorkspace } : {}),
                ...(targetNode ? { targetNode } : {}),
                ...(tenantId ? { tenantId } : {}),
              });
              const outcome = teamRun.results?.[evalCase.targetId] ?? Object.values(teamRun.results ?? {})[0];
              let teamTokens = 0;
              const seenRunIds = new Set<string>();
              for (const mr of outcome?.memberResults ?? []) {
                const rid = typeof mr.taskRunId === 'string' ? mr.taskRunId.trim() : '';
                if (!rid || seenRunIds.has(rid)) continue;
                seenRunIds.add(rid);
                const row = dispatcher.stateStore.getTask(rid);
                if (row) {
                  teamTokens += extractTokensFromMetricsJson(row.metricsJson);
                } else if (parseFederatedRunId(rid)) {
                  const remoteTask = await dispatcher.getTaskAsync(rid, tenantId ? { tenantId } : undefined).catch(() => null);
                  if (remoteTask?.metrics) {
                    teamTokens += extractTokensFromMetricsJson(JSON.stringify(remoteTask.metrics));
                  }
                }
              }
              const status = teamRun.status === 'succeeded' ? 'succeeded' : 'failed';
              return {
                outputText: outcome?.finalSummary || '',
                durationMs: Date.now() - startedAt,
                tokensUsed: teamTokens,
                workspaceDir: validatedWorkspace,
                status,
              };
            } catch (err) {
              return {
                outputText: err instanceof Error ? err.message : String(err),
                durationMs: Date.now() - startedAt,
                tokensUsed: 0,
                workspaceDir: null,
                status: 'failed',
              };
            }
          }
          const dispatchReq: Record<string, unknown> = {
            task: evalCase.prompt,
            wait_seconds: waitSeconds,
            agent_id: evalCase.targetId,
            ...(targetNode ? { target_node: targetNode } : {}),
            ...(validatedWorkspace ? { inputs: { workspace: validatedWorkspace } } : {}),
          };
          try {
            const view = await dispatcher.dispatchTask(dispatchReq, {
              auditContext: {
                ...(tenantId ? { tenantId } : {}),
              },
            });
            const row = dispatcher.stateStore.getTask(view.run_id);
            const tokensUsed = row
              ? extractTokensFromMetricsJson(row.metricsJson)
              : extractTokensFromMetricsJson(view.metrics ? JSON.stringify(view.metrics) : null);
            const summaryText =
              typeof view.summary === 'string' && view.summary.trim()
                ? view.summary
                : (typeof (view.result as Record<string, unknown> | null)?.['summary'] === 'string'
                    ? String((view.result as Record<string, unknown>)['summary'])
                    : JSON.stringify(view.result ?? ''));
            return {
              outputText: summaryText,
              durationMs: Date.now() - startedAt,
              tokensUsed,
              workspaceDir: validatedWorkspace,
              status: view.status,
            };
          } catch (err) {
            return {
              outputText: err instanceof Error ? err.message : String(err),
              durationMs: Date.now() - startedAt,
              tokensUsed: 0,
              workspaceDir: null,
              status: 'failed',
            };
          }
        },
        label,
      );
      evalStore.saveRunReport(report);
      const comparison = baselineReport ? compareGoldenEvalRuns(baselineReport, report) : null;
      sendJson(res, 200, { report, ...(comparison ? { comparison } : {}) });
    } catch (err) {
      sendJson(res, 400, { error: { code: 'eval_run_failed', message: err instanceof Error ? err.message : String(err) } });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/evals/compare') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const baseline = body['baseline'] as GoldenEvalRunReport | undefined;
    const candidate = body['candidate'] as GoldenEvalRunReport | undefined;
    if (!baseline?.results || !candidate?.results) {
      sendJson(res, 400, { error: { code: 'invalid_eval_compare', message: 'baseline and candidate run reports with results are required' } });
      return true;
    }
    const comparison = compareGoldenEvalRuns(baseline, candidate);
    sendJson(res, 200, { comparison });
    return true;
  }

  // ---- P55.2: Agent Trajectory -> Workflow Draft Distillation ----

  const distillMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/distill-workflow$/);
  if (method === 'POST' && distillMatch?.[1]) {
    const threadId = safeDecodePathSegment(distillMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const messages = dispatcher.agentTeams.listChatMessages(threadId, tenantId, 200);
      if (messages.length === 0) {
        sendJson(res, 404, { error: { code: 'thread_not_found', message: 'Chat thread has no messages to distill' } });
        return true;
      }
      const groupCfg = dispatcher.agentTeams.getGroupConfig(threadId, tenantId);
      const distilled = distillThreadToWorkflowDraft({
        threadId,
        workflowId: typeof body['workflow_id'] === 'string' ? body['workflow_id'] : (typeof body['workflowId'] === 'string' ? body['workflowId'] : undefined),
        name: typeof body['name'] === 'string' ? body['name'] : undefined,
        messages,
        groupMembers: groupCfg.members,
      });
      let savedDraft: { saved: boolean; version?: string; error?: string } = { saved: false };
      if (body['save_draft'] === true || body['saveDraft'] === true) {
        const explicitVersion = typeof body['version'] === 'string' && body['version'].trim()
          ? body['version'].trim()
          : null;
        const candidateVersions = explicitVersion
          ? [explicitVersion]
          : Array.from({ length: 50 }, (_, idx) => `0.1.${idx}`);
        let lastErr: unknown = null;
        for (const candidateVer of candidateVersions) {
          try {
            dispatcher.createWorkflowDraft(distilled.draft as unknown, candidateVer, {
              tenantId: tenantId ?? null,
              actor: apiPrincipal?.clientId ?? 'dashboard',
            });
            savedDraft = { saved: true, version: candidateVer };
            lastErr = null;
            break;
          } catch (saveErr) {
            lastErr = saveErr;
            if (!explicitVersion && saveErr instanceof PolicyViolationError && saveErr.code === 'workflow_version_exists') {
              continue;
            }
            break;
          }
        }
        if (lastErr) {
          savedDraft = { saved: false, error: lastErr instanceof Error ? lastErr.message : String(lastErr) };
        }
      }
      sendJson(res, 200, { ...distilled, savedDraft });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'distill_workflow_failed', message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }

  // ---- P55.3: Thread Rework Cost Analytics & Task Trace Timeline ----

  const analyticsMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/analytics$/);
  if ((method === 'GET' || method === 'HEAD') && analyticsMatch?.[1]) {
    const threadId = safeDecodePathSegment(analyticsMatch[1]);
    try {
      const messages = dispatcher.agentTeams.listChatMessages(threadId, tenantId, 200);
      const tokensByRunId = new Map<string, number>();
      let remoteLookups = 0;
      for (const m of messages) {
        const meta = m.metadata as Record<string, unknown>;
        const runId = typeof meta['taskRunId'] === 'string'
          ? String(meta['taskRunId'])
          : '';
        if (runId && !tokensByRunId.has(runId)) {
          const row = dispatcher.stateStore.getTask(runId);
          if (row) {
            tokensByRunId.set(runId, extractTokensFromMetricsJson(row.metricsJson));
          } else if (typeof meta['tokensUsed'] === 'number' && Number.isFinite(meta['tokensUsed'])) {
            tokensByRunId.set(runId, meta['tokensUsed']);
          } else if (parseFederatedRunId(runId) && remoteLookups < 8) {
            remoteLookups += 1;
            try {
              const remoteTask = await dispatcher.getTaskAsync(runId, tenantId ? { tenantId } : undefined);
              const rawMetrics = remoteTask?.metrics ? JSON.stringify(remoteTask.metrics) : null;
              tokensByRunId.set(runId, extractTokensFromMetricsJson(rawMetrics));
            } catch {
              tokensByRunId.set(runId, 0);
            }
          }
        }
      }
      const ledger = computeReworkCostLedger({ threadId, messages, taskTokensByRunId: tokensByRunId });
      sendJson(res, 200, { ledger });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'analytics_failed', message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }

  const timelineMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/timeline$/);
  if ((method === 'GET' || method === 'HEAD') && timelineMatch?.[1]) {
    const runId = safeDecodePathSegment(timelineMatch[1]);
    const task = await dispatcher.getTaskAsync(runId, tenantId ? { tenantId } : undefined).catch(() => null);
    const taskTenant = task?.audit_context?.tenantId ?? null;
    if (
      !task
      || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || taskTenant !== apiPrincipal.tenantId))
    ) {
      sendJson(res, 404, { error: { code: 'task_not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const eventPage = await dispatcher.getTaskEvents(runId, 500, 0, tenantId ? { tenantId } : undefined).catch(() => null);
    const events = eventPage?.events ?? dispatcher.stateStore.getEvents(runId, 500, 0);
    const timeline = buildTaskTraceTimeline({
      runId,
      events,
      createdAt: task.created_at ?? null,
      finishedAt: task.finished_at ?? null,
    });
    sendJson(res, 200, { timeline });
    return true;
  }

  return false;
}
