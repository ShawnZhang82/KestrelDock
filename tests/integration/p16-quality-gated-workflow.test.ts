import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { validateWorkflowDefinitionV1, type WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import {
  createWorkflowTestHarness,
  makeSyntheticCapabilityCandidate,
  type WorkflowTestHarness,
} from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function loadV3(): WorkflowDefinitionV1 {
  return JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'workflows', 'topic-to-narrated-video.v3.json'), 'utf8'),
  ) as WorkflowDefinitionV1;
}

function makeFullVideoCandidate(nodeId = 'hub-1') {
  const base = makeSyntheticCapabilityCandidate({
    nodeId,
    cpuCores: 8,
    roles: ['copywriting/drafter', 'copywriting/copy_editor', 'data-analysis/analyst', 'office/slide_designer'],
  });
  const nowIso = new Date().toISOString();
  const extraKeys = [
    'font.cjk.available',
    'network.egress.internet',
    'binary.ffmpeg.available',
    'binary.ffprobe.available',
    'binary.pdftoppm.available',
    'binary.soffice.available',
    'tool.custom.validate_deck_spec.available',
    'tool.custom.render_topic_deck.available',
    'tool.custom.synth_topic_tts.available',
    'tool.custom.encode_topic_video.available',
    'tool.custom.media_qa_check.available',
  ];
  const snap = base.snapshot as { capabilities?: Array<Record<string, unknown>>; expiresAt?: string; collectedAt?: string } | undefined;
  if (snap && Array.isArray(snap.capabilities)) {
    const template = snap.capabilities[0] ?? {
      temporalClass: 'static',
      unit: 'none',
      evidence: { state: 'verified', source: 'verification_probe', observedAt: nowIso, expiresAt: snap.expiresAt ?? nowIso },
    };
    for (const key of extraKeys) {
      const temporalClass =
        key === 'network.egress.internet' || key.startsWith('tool.custom.')
          ? 'dynamic'
          : 'static';
      snap.capabilities.push({
        ...template,
        key,
        temporalClass,
        unit: 'none',
        value: true,
        evidence: {
          state: 'verified',
          source: 'verification_probe',
          observedAt: snap.collectedAt ?? nowIso,
          expiresAt: snap.expiresAt ?? nowIso,
        },
      });
    }
  }
  return base;
}

describe('P16/P34 Quality-Gated & Human-in-the-Loop Benchmark Workflow (topic-to-narrated-video@3.0.0)', () => {
  let harness: WorkflowTestHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it('passes static validation with 4 quality layers, 2 approval gates, persisted qualityGatePolicy, and no hardcoded hosts', () => {
    const def = loadV3();
    const res = validateWorkflowDefinitionV1(def);
    assert.equal(res.ok, true, JSON.stringify(res.issues, null, 2));

    const byId = new Map(def.nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('validate_deck_spec')?.kind, 'worker_tool');
    assert.equal(byId.get('review_content_quality')?.roleId, 'copywriting/copy_editor');
    assert.equal(byId.get('spec_approval')?.kind, 'approval');
    assert.equal(byId.get('media_qa_check')?.kind, 'worker_tool');
    assert.equal(byId.get('final_qa_gate')?.kind, 'quality_gate');
    assert.equal(byId.get('final_qa_gate')?.qualityGatePolicy?.minContentQualityScore, 75);
    assert.equal(byId.get('final_qa_gate')?.qualityGatePolicy?.maxReworkIterations, 1);
    assert.equal(byId.get('final_delivery_approval')?.kind, 'approval');

    for (const node of def.nodes) {
      assert.equal(node.allowedNodes, undefined);
      const hard = node.capabilityRequirements?.hardRequirements ?? [];
      assert.equal(hard.some((r) => r.key === 'backend.summary.health'), false);
    }

    // Invalid qualityGatePolicy fails closed
    const bad = loadV3();
    const gate = bad.nodes.find((n) => n.id === 'final_qa_gate')!;
    gate.qualityGatePolicy = { minContentQualityScore: 150, maxReworkIterations: 9 };
    const badRes = validateWorkflowDefinitionV1(bad);
    assert.equal(badRes.ok, false);
    assert.ok(badRes.issues.some((i) => i.code === 'invalid_quality_gate_policy'));
  });

  it('runs deterministic validate_deck_spec Python tool: accepts clean spec and rejects placeholders/missing narration', () => {
    const script = path.join(PROJECT_ROOT, 'workflows', 'tools', 'validate_deck_spec', 'run.py');
    const goodOut = execFileSync('python3', [script], {
      input: JSON.stringify({
        outline: '# Intro\n# Data',
        scripts: ['Welcome to slide 1', 'Here are the verified numbers'],
        datasets: [{ name: 'revenue', values: [1, 2, 3] }],
        design_spec: 'apple-editorial-light layout',
      }),
      encoding: 'utf8',
    });
    const good = JSON.parse(goodOut);
    assert.equal(good.ok, true);
    assert.equal(good.verificationResult.accepted, true);

    let failedStdout = '';
    try {
      execFileSync('python3', [script], {
        input: JSON.stringify({
          outline: '# Intro with TODO marker',
          scripts: [],
          datasets: null,
          design_spec: '{{unresolved}}',
        }),
        encoding: 'utf8',
      });
      assert.fail('Expected non-zero exit for invalid deck spec');
    } catch (err) {
      failedStdout = String((err as { stdout?: string }).stdout ?? '');
    }
    const bad = JSON.parse(failedStdout);
    assert.equal(bad.ok, false);
    assert.equal(bad.verificationResult.accepted, false);
    assert.ok(bad.issues.length >= 2);

    // Built-in role envelope mode ({ summary, sections })
    const envGood = JSON.parse(
      execFileSync('python3', [script], {
        input: JSON.stringify({
          research_summary: '3-slide outline with spoken narration',
          research_sections: [{ title: 'Slide 1', content: 'Intro' }],
          data_summary: 'Verified qualitative comparison',
          data_sections: [{ title: 'Data', content: '3 modules' }],
          design_summary: 'apple-editorial-light 16:9 blueprint',
          design_sections: [{ title: 'Theme', content: 'Light grid' }],
        }),
        encoding: 'utf8',
      }),
    );
    assert.equal(envGood.ok, true);
    assert.equal(envGood.verificationResult.accepted, true);
    assert.equal(envGood.checks.research_present, true);
    assert.equal(envGood.checks.data_present, true);
    assert.equal(envGood.checks.design_present, true);
    assert.equal(envGood.checks.no_placeholders, true);

    let envBadStdout = '';
    try {
      execFileSync('python3', [script], {
        input: JSON.stringify({
          research_summary: '骨架稿，事实均以 [TBD] 占位',
          research_sections: [],
          data_summary: '',
          data_sections: [],
          design_summary: 'Layout ready',
          design_sections: [{ title: 'Layout', content: 'clean' }],
        }),
        encoding: 'utf8',
      });
      assert.fail('Expected non-zero exit for envelope with [TBD] and empty data');
    } catch (err) {
      envBadStdout = String((err as { stdout?: string }).stdout ?? '');
    }
    const envBad = JSON.parse(envBadStdout);
    assert.equal(envBad.ok, false);
    assert.equal(envBad.checks.data_present, false);
    assert.equal(envBad.checks.no_placeholders, false);

    // Negation statements mentioning placeholder keywords (including bracketed [TBD]) should not false-positive
    const envNegated = JSON.parse(
      execFileSync('python3', [script], {
        input: JSON.stringify({
          research_summary: '所有事实来自 source brief，无 TODO/TBD/PLACEHOLDER 占位符。',
          research_sections: [{ title: 'Slide 1', content: 'Verified intro' }],
          data_summary: 'Qualitative summary with no TBD placeholders.',
          data_sections: [{ title: 'Data', content: '3 tiers' }],
          design_summary: '无占位符；无 [TBD] 项。apple-editorial-light 16:9 blueprint',
          design_sections: [{ title: 'Theme', content: 'Light grid' }],
        }),
        encoding: 'utf8',
      }),
    );
    assert.equal(envNegated.ok, true);
    assert.equal(envNegated.checks.no_placeholders, true);
  });

  it('Path A: rejecting at spec_approval halts immediately before PPTX rendering, TTS, or video encoding', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const baseDef = loadV3();
    const def: WorkflowDefinitionV1 = {
      ...baseDef,
      placement: { ...baseDef.placement, roleReadinessPolicy: 'off' },
    };
    d.createWorkflowDraft(def, '3.0.0');
    d.validateWorkflowVersion('topic-to-narrated-video', '3.0.0');
    d.publishWorkflowVersion('topic-to-narrated-video', '3.0.0');

    const executed: string[] = [];
    const candidate = makeFullVideoCandidate('hub-1');
    const started = await d.startWorkflowRun('topic-to-narrated-video', {
      version: '3.0.0',
      inputs: { topic: 'KestrelDock Benchmarks', audience: 'engineers', slide_count: 8, visual_style: 'apple-editorial-light' },
      placementCandidates: [candidate],
      stageExecutorOverride: async ({ node }) => {
        executed.push(node.id);
        if (node.id === 'research_outline') return { status: 'succeeded', output: { outline_md: '# Slide', narration_scripts: ['Hi'] } };
        if (node.id === 'quant_data_verify') return { status: 'succeeded', output: { chart_datasets_json: [{ x: 1 }] } };
        if (node.id === 'visual_blueprint') return { status: 'succeeded', output: { design_spec_md: 'clean' } };
        if (node.id === 'validate_deck_spec') {
          return {
            status: 'succeeded',
            output: { ok: true, verificationResult: { accepted: true, decisionHash: 'a'.repeat(64) } },
          };
        }
        if (node.id === 'review_content_quality') {
          return {
            status: 'succeeded',
            output: {
              review_summary: 'Needs tighter storytelling',
              semanticEvaluation: {
                evaluatorAgentId: 'copywriting/copy_editor',
                evaluatorRunId: 'eval_1',
                score: 62,
                status: 'failed',
                rationale: 'Too generic',
                evaluatedAt: new Date().toISOString(),
              },
            },
          };
        }
        return { status: 'succeeded', output: {} };
      },
    });

    const paused = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(paused?.status, 'awaiting_approval');
    assert.equal(paused?.stages['spec_approval']?.status, 'awaiting_approval');
    assert.equal(executed.includes('render_topic_deck'), false);
    assert.equal(executed.includes('synth_topic_tts'), false);
    assert.equal(executed.includes('encode_topic_video'), false);

    d.approveWorkflowStage(started.runId, 'spec_approval', {
      status: 'rejected',
      approverId: 'operator',
      note: 'Script too generic; revise before rendering.',
    });
    const halted = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(halted?.status, 'failed');
    assert.equal(halted?.stages['spec_approval']?.errorCode, 'approval_rejected');
    assert.equal(executed.includes('render_topic_deck'), false);
    assert.equal(executed.includes('synth_topic_tts'), false);
    assert.equal(executed.includes('encode_topic_video'), false);
  });

  it('Path B: approve #1 -> media_qa_check fails once -> bounded rework -> passes -> approve #2 -> registers deliverable', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const baseDef = loadV3();
    const def: WorkflowDefinitionV1 = {
      ...baseDef,
      placement: { ...baseDef.placement, roleReadinessPolicy: 'off' },
    };
    d.createWorkflowDraft(def, '3.0.0');
    d.validateWorkflowVersion('topic-to-narrated-video', '3.0.0');
    d.publishWorkflowVersion('topic-to-narrated-video', '3.0.0');

    let qaCalls = 0;
    const candidate = makeFullVideoCandidate('hub-1');
    const started = await d.startWorkflowRun('topic-to-narrated-video', {
      version: '3.0.0',
      inputs: { topic: 'KestrelDock v1', audience: 'team', slide_count: 8, visual_style: 'rapha-dark' },
      placementCandidates: [candidate],
      stageExecutorOverride: async ({ node }) => {
        if (node.id === 'research_outline') return { status: 'succeeded', output: { outline_md: '# Deck', narration_scripts: ['Hello'] } };
        if (node.id === 'quant_data_verify') return { status: 'succeeded', output: { chart_datasets_json: [{ x: 1 }] } };
        if (node.id === 'visual_blueprint') return { status: 'succeeded', output: { design_spec_md: 'rapha-dark' } };
        if (node.id === 'validate_deck_spec') {
          return { status: 'succeeded', output: { ok: true, verificationResult: { accepted: true, decisionHash: 'b'.repeat(64) } } };
        }
        if (node.id === 'review_content_quality') {
          return {
            status: 'succeeded',
            output: {
              review_summary: 'Clear narrative and accurate numbers.',
              semanticEvaluation: {
                evaluatorAgentId: 'copywriting/copy_editor',
                evaluatorRunId: 'eval_2',
                score: 88,
                status: 'passed',
                rationale: 'Strong pacing and clarity',
                evaluatedAt: new Date().toISOString(),
              },
            },
          };
        }
        if (node.id === 'render_topic_deck') return { status: 'succeeded', output: { pptx_artifact: '/tmp/deck.pptx' } };
        if (node.id === 'synth_topic_tts') return { status: 'succeeded', output: { audio_dir: '/tmp/audio' } };
        if (node.id === 'encode_topic_video') {
          return { status: 'succeeded', output: { softsub_mp4: '/tmp/out.mp4', hardsub_mp4: '/tmp/hard.mp4', subtitles_srt: '/tmp/out.srt' } };
        }
        if (node.id === 'media_qa_check') {
          qaCalls += 1;
          const ok = qaCalls >= 2;
          return {
            status: 'succeeded',
            output: {
              ok,
              verificationResult: {
                accepted: ok,
                decisionHash: (ok ? 'd' : 'c').repeat(64),
                failedChecks: ok ? [] : ['av_duration_sync'],
              },
            },
          };
        }
        return null;
      },
    });

    const atPreRender = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(atPreRender?.status, 'awaiting_approval');
    assert.equal(atPreRender?.stages['spec_approval']?.status, 'awaiting_approval');

    d.approveWorkflowStage(started.runId, 'spec_approval', { status: 'approved', approverId: 'operator', note: 'Looks good' });

    const atFinalApproval = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(atFinalApproval?.status, 'awaiting_approval');
    assert.equal(qaCalls, 2, 'Should trigger 1 bounded rework and re-run media_qa_check');
    assert.equal(atFinalApproval?.stages['final_qa_gate']?.qualityGateResult?.outcome, 'passed');
    assert.equal(atFinalApproval?.stages['final_qa_gate']?.reworkCount, 1);
    assert.equal(atFinalApproval?.stages['final_delivery_approval']?.status, 'awaiting_approval');

    d.approveWorkflowStage(started.runId, 'final_delivery_approval', { status: 'approved', approverId: 'operator', note: 'Ship it' });
    const completed = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(completed?.status, 'succeeded', JSON.stringify(completed));
    assert.equal(completed?.stages['deliverables_artifact']?.status, 'succeeded');
    assert.ok((completed?.stages['deliverables_artifact']?.artifactIds.length ?? 0) >= 1);
  });
});
