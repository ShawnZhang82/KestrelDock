import assert from 'node:assert/strict';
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

function loadV4(): WorkflowDefinitionV1 {
  return JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'workflows', 'topic-to-narrated-video.v4.json'), 'utf8'),
  ) as WorkflowDefinitionV1;
}

function makeFullVideoCandidate(nodeId = 'hub-1') {
  const base = makeSyntheticCapabilityCandidate({ nodeId, cpuCores: 8 });
  const snap = base.snapshot as { capabilities: Array<Record<string, unknown>>; collectedAt: string; expiresAt: string };
  for (const key of [
    'font.cjk.available',
    'network.egress.internet',
    'binary.ffmpeg.available',
    'binary.ffprobe.available',
    'binary.pdftoppm.available',
    'binary.soffice.available',
    'tool.custom.validate_deck_spec.available',
    'tool.custom.compile_deck_spec.available',
    'tool.custom.render_topic_deck.available',
    'tool.custom.ppt_qa_check.available',
    'tool.custom.synth_topic_tts.available',
    'tool.custom.encode_topic_video.available',
    'tool.custom.media_qa_check.available',
    'tool.custom.burn_topic_hardsub.available',
  ]) {
    const temporalClass =
      key === 'network.egress.internet' || key.startsWith('tool.custom.') ? 'dynamic' : 'static';
    snap.capabilities.push({
      key,
      temporalClass,
      unit: 'none',
      value: true,
      evidence: { state: 'verified', source: 'verification_probe', observedAt: snap.collectedAt, expiresAt: snap.expiresAt },
    });
  }
  return base;
}

describe('P16 v4.0.0 — 3 Human Approvals (Copy -> PPT -> Video), Voice/Subtitle Redo & Optional Hardsub Branch', () => {
  let harness: WorkflowTestHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it('validates topic-to-narrated-video.v4.json with 3 approval gates and conditional hardsub edge', () => {
    const def = loadV4();
    const res = validateWorkflowDefinitionV1(def);
    assert.equal(res.ok, true, JSON.stringify(res.issues, null, 2));
    const approvals = def.nodes.filter((n) => n.kind === 'approval').map((n) => n.id);
    assert.deepEqual(approvals, ['copy_approval', 'ppt_approval', 'video_review_approval']);
    assert.ok(def.inputSchema.fields['source_brief'] && def.inputSchema.fields['source_brief'].required === false);
    assert.ok(def.edges?.some((e) => e.from === 'video_review_approval' && e.to === 'burn_final_hardsub' && e.condition === '$node.video_review_approval.burn_hardsub == true'));
  });

  it('supports copy_approval -> ppt_approval reject (zero TTS/video waste)', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const def = { ...loadV4(), placement: { ...loadV4().placement, roleReadinessPolicy: 'off' as const } };
    d.createWorkflowDraft(def, '4.1.0');
    d.validateWorkflowVersion('topic-to-narrated-video', '4.1.0');
    d.publishWorkflowVersion('topic-to-narrated-video', '4.1.0');

    const executed: string[] = [];
    const started = await d.startWorkflowRun('topic-to-narrated-video', {
      version: '4.1.0',
      inputs: { topic: 'KestrelDock', source_brief: 'Verified multi-node platform.', audience: 'team', slide_count: 8, visual_style: 'apple-editorial-light' },
      placementCandidates: [makeFullVideoCandidate()],
      stageExecutorOverride: async ({ node }) => {
        executed.push(node.id);
        if (node.id === 'research_outline') return { status: 'succeeded', output: { summary: 'Outline ready', sections: [{ title: 'Slide 1', content: 'Hi' }] } };
        if (node.id === 'quant_data_verify') return { status: 'succeeded', output: { summary: 'Data ready', sections: [{ title: 'Dataset', content: '[1,2,3]' }] } };
        if (node.id === 'visual_blueprint') return { status: 'succeeded', output: { summary: 'Light editorial layout', sections: [{ title: 'Theme', content: 'light' }] } };
        if (node.id === 'validate_deck_spec') return { status: 'succeeded', output: { ok: true, issues: [], verificationResult: { accepted: true, decisionHash: 'a'.repeat(64) } } };
        if (node.id === 'review_content_quality') {
          return {
            status: 'succeeded',
            output: {
              summary: 'Good (86/100)',
              sections: [{ title: 'Review', content: 'Clear and accurate' }],
            },
          };
        }
        if (node.id === 'compile_deck_spec') return { status: 'succeeded', output: { spec_path: '/tmp/deck_spec.json', slide_count: 4, charts_count: 2, diagrams_count: 2 } };
        if (node.id === 'render_topic_deck') return { status: 'succeeded', output: { pptx_artifact: '/tmp/deck.pptx' } };
        if (node.id === 'ppt_qa_check') return { status: 'succeeded', output: { ok: true, checks: { has_visuals: true }, issues: [], slide_count: 4, visual_slides: 4, slides_preview_grid: '/tmp/grid.png', verificationResult: { accepted: true, decisionHash: 'c'.repeat(64), failedChecks: [] } } };
        return { status: 'succeeded', output: {} };
      },
    });

    const atCopy = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(atCopy?.stages['copy_approval']?.status, 'awaiting_approval');
    assert.equal(executed.includes('render_topic_deck'), false);

    d.approveWorkflowStage(started.runId, 'copy_approval', { status: 'approved', approverId: 'op' });
    const atPpt = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(atPpt?.stages['ppt_approval']?.status, 'awaiting_approval');
    assert.equal(executed.includes('render_topic_deck'), true);
    assert.equal(executed.includes('synth_topic_tts'), false, 'TTS must wait until PPT is approved');

    d.approveWorkflowStage(started.runId, 'ppt_approval', { status: 'rejected', approverId: 'op', note: 'Adjust slide 3 layout' });
    const halted = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(halted?.status, 'failed');
    assert.equal(executed.includes('synth_topic_tts'), false);
    assert.equal(executed.includes('encode_topic_video'), false);
  });

  it('supports interactive voice/subtitle redo + optional hardsub burn-in branch (true runs, false skips)', async () => {
    for (const burnChoice of [true, false] as const) {
      harness = await createWorkflowTestHarness();
      const d = harness.dispatcher;
      const def = { ...loadV4(), placement: { ...loadV4().placement, roleReadinessPolicy: 'off' as const } };
      d.createWorkflowDraft(def, '4.1.0');
      d.validateWorkflowVersion('topic-to-narrated-video', '4.1.0');
      d.publishWorkflowVersion('topic-to-narrated-video', '4.1.0');

      const voicesSeen: string[] = [];
      let hardsubRuns = 0;
      const started = await d.startWorkflowRun('topic-to-narrated-video', {
        version: '4.1.0',
        inputs: { topic: 'Demo', audience: 'team', slide_count: 6, visual_style: 'rapha-dark', voice: 'zh-CN-YunxiNeural' },
        placementCandidates: [makeFullVideoCandidate()],
        stageExecutorOverride: async ({ node, run }) => {
          if (node.id === 'research_outline') return { status: 'succeeded', output: { summary: 'Deck', sections: [{ title: 'Slide 1', content: 'Hi' }] } };
          if (node.id === 'quant_data_verify') return { status: 'succeeded', output: { summary: 'Data', sections: [{ title: 'Metrics', content: '[{x:1}]' }] } };
          if (node.id === 'visual_blueprint') return { status: 'succeeded', output: { summary: 'Dark theme', sections: [{ title: 'Layout', content: 'dark' }] } };
          if (node.id === 'validate_deck_spec') return { status: 'succeeded', output: { ok: true, issues: [], verificationResult: { accepted: true, decisionHash: 'a'.repeat(64) } } };
          if (node.id === 'review_content_quality') {
            return {
              status: 'succeeded',
              output: {
                summary: 'Clear (90/100)',
                sections: [{ title: 'Feedback', content: 'Great' }],
              },
            };
          }
          if (node.id === 'compile_deck_spec') return { status: 'succeeded', output: { spec_path: '/tmp/deck_spec.json', slide_count: 4, charts_count: 2, diagrams_count: 2 } };
        if (node.id === 'render_topic_deck') return { status: 'succeeded', output: { pptx_artifact: '/tmp/deck.pptx' } };
        if (node.id === 'ppt_qa_check') return { status: 'succeeded', output: { ok: true, checks: { has_visuals: true }, issues: [], slide_count: 4, visual_slides: 4, slides_preview_grid: '/tmp/grid.png', verificationResult: { accepted: true, decisionHash: 'c'.repeat(64), failedChecks: [] } } };
          if (node.id === 'synth_topic_tts') {
            voicesSeen.push(String(run.inputs['voice'] ?? ''));
            return { status: 'succeeded', output: { audio_dir: '/tmp/audio', subtitles_srt: '/tmp/sub.srt' } };
          }
          if (node.id === 'encode_topic_video') return { status: 'succeeded', output: { softsub_mp4: '/tmp/soft.mp4', subtitles_srt: '/tmp/sub.srt' } };
          if (node.id === 'media_qa_check') return { status: 'succeeded', output: { ok: true, verificationResult: { accepted: true, decisionHash: 'b'.repeat(64), failedChecks: [] } } };
          if (node.id === 'burn_final_hardsub') {
            hardsubRuns += 1;
            return { status: 'succeeded', output: { hardsub_mp4: '/tmp/hard.mp4' } };
          }
          return null;
        },
      });

      await d.waitForWorkflowRun(started.runId, 10);
      d.approveWorkflowStage(started.runId, 'copy_approval', { status: 'approved', approverId: 'op' });
      await d.waitForWorkflowRun(started.runId, 10);
      d.approveWorkflowStage(started.runId, 'ppt_approval', { status: 'approved', approverId: 'op' });
      const atVideo1 = await d.waitForWorkflowRun(started.runId, 10);
      assert.equal(atVideo1?.stages['video_review_approval']?.status, 'awaiting_approval');

      // On first video review, request changing TTS voice & re-encoding
      if (burnChoice) {
        d.approveWorkflowStage(started.runId, 'video_review_approval', {
          status: 'approved',
          approverId: 'op',
          note: 'Switch to XiaoxiaoNeural voice and adjust subtitle phrasing',
          redoStages: ['synth_topic_tts', 'encode_topic_video', 'media_qa_check', 'final_qa_gate'],
          inputOverrides: { voice: 'zh-CN-XiaoxiaoNeural', subtitle_style: 'larger-bottom-margin' },
        });
        const atVideo2 = await d.waitForWorkflowRun(started.runId, 10);
        assert.equal(atVideo2?.stages['video_review_approval']?.status, 'awaiting_approval');
        assert.deepEqual(voicesSeen, ['zh-CN-YunxiNeural', 'zh-CN-XiaoxiaoNeural']);
      }

      // Final video approval deciding whether to burn hard subtitles
      d.approveWorkflowStage(started.runId, 'video_review_approval', {
        status: 'approved',
        approverId: 'op',
        decisions: { burn_hardsub: burnChoice },
      });
      const completed = await d.waitForWorkflowRun(started.runId, 10);
      assert.equal(completed?.status, 'succeeded', JSON.stringify(completed));
      assert.equal(hardsubRuns, burnChoice ? 1 : 0);
      assert.equal(completed?.stages['burn_final_hardsub']?.status, burnChoice ? 'succeeded' : 'skipped');
      assert.equal(completed?.stages['deliverables_artifact']?.status, 'succeeded');

      await harness.cleanup();
      harness = null;
    }
  });

  it('persists compact approvalContext and exposes MCP list_pending_approvals / get_workflow_approval_context / wait_for_workflow_run / approve_workflow_stage', async () => {
    const { createKestrelDockMcpServer } = await import('../../dispatcher/core/mcp-server.js');
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const def = { ...loadV4(), placement: { ...loadV4().placement, roleReadinessPolicy: 'off' as const } };
    d.createWorkflowDraft(def, '4.1.1');
    d.validateWorkflowVersion('topic-to-narrated-video', '4.1.1');
    d.publishWorkflowVersion('topic-to-narrated-video', '4.1.1');

    const started = await d.startWorkflowRun('topic-to-narrated-video', {
      version: '4.1.1',
      inputs: { topic: 'ApprovalPacket', audience: 'engineers', slide_count: 3 },
      placementCandidates: [makeFullVideoCandidate()],
      stageExecutorOverride: async ({ node }) => {
        if (node.id === 'research_outline') return { status: 'succeeded', output: { summary: 'Outline ok', sections: [{ title: 'S1', content: 'Body' }] } };
        if (node.id === 'quant_data_verify') return { status: 'succeeded', output: { summary: 'Data ok', sections: [{ title: 'D1', content: '123' }] } };
        if (node.id === 'visual_blueprint') return { status: 'succeeded', output: { summary: 'Visual ok', sections: [{ title: 'V1', content: 'Light' }] } };
        if (node.id === 'validate_deck_spec') return { status: 'succeeded', output: { ok: true, checks: { no_placeholders: true }, issues: [], verificationResult: { accepted: true, decisionHash: 'a'.repeat(64) } } };
        if (node.id === 'review_content_quality') return { status: 'succeeded', output: { summary: '88/100 Pass', sections: [{ title: 'Score', content: '88/100' }] } };
        if (node.id === 'compile_deck_spec') return { status: 'succeeded', output: { spec_path: '/tmp/deck_spec.json', slide_count: 4, charts_count: 2, diagrams_count: 2 } };
        if (node.id === 'render_topic_deck') return { status: 'succeeded', output: { pptx_artifact: '/tmp/deck.pptx' } };
        if (node.id === 'ppt_qa_check') return { status: 'succeeded', output: { ok: true, checks: { has_visuals: true }, issues: [], slide_count: 4, visual_slides: 4, slides_preview_grid: '/tmp/grid.png', verificationResult: { accepted: true, decisionHash: 'c'.repeat(64), failedChecks: [] } } };
        if (node.id === 'synth_topic_tts') return { status: 'succeeded', output: { audio_dir: '/tmp/audio', subtitles_srt: '/tmp/sub.srt' } };
        if (node.id === 'encode_topic_video') return { status: 'succeeded', output: { softsub_mp4: '/tmp/soft.mp4', subtitles_srt: '/tmp/sub.srt' } };
        if (node.id === 'media_qa_check') return { status: 'succeeded', output: { ok: true, verificationResult: { accepted: true, decisionHash: 'b'.repeat(64), failedChecks: [] } } };
        if (node.id === 'burn_final_hardsub') return { status: 'succeeded', output: { hardsub_mp4: '/tmp/hard.mp4' } };
        return null;
      },
    });

    const rwMcp = createKestrelDockMcpServer(d, { readOnly: false }) as unknown as {
      _requestHandlers: Map<string, (req: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>;
    };
    const roMcp = createKestrelDockMcpServer(d, { readOnly: true }) as unknown as {
      _requestHandlers: Map<string, (req: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>;
    };
    const callRw = (name: string, args: Record<string, unknown>) =>
      rwMcp._requestHandlers.get('tools/call')!({ method: 'tools/call', params: { name, arguments: args } });
    const callRo = (name: string, args: Record<string, unknown>) =>
      roMcp._requestHandlers.get('tools/call')!({ method: 'tools/call', params: { name, arguments: args } });

    const waitRes = await callRw('wait_for_workflow_run', { run_id: started.runId, timeout_seconds: 10 });
    const waitPayload = JSON.parse(waitRes.content[0]!.text) as { run: { status: string; snapshot?: unknown }; pending_approvals?: Array<{ stageId: string; summary: string; reviewInputs: Record<string, unknown>; availableActions: { approve: boolean; reject: boolean; allowedInputOverrideKeys: string[] } }> };
    assert.equal(waitPayload.run.status, 'awaiting_approval');
    assert.equal(waitPayload.run.snapshot, undefined, 'wait_for_workflow_run must omit bulky snapshot');
    assert.equal(waitPayload.pending_approvals?.[0]?.stageId, 'copy_approval');
    assert.equal(waitPayload.pending_approvals?.[0]?.summary, '88/100 Pass');
    assert.equal(waitPayload.pending_approvals?.[0]?.reviewInputs['validation_ok'], true);
    assert.ok(waitPayload.pending_approvals?.[0]?.availableActions.allowedInputOverrideKeys.includes('voice'));

    const listRes = await callRo('list_pending_approvals', { workflow_id: 'topic-to-narrated-video' });
    const listPayload = JSON.parse(listRes.content[0]!.text) as { approvals: Array<{ runId: string; stageId: string }> };
    assert.ok(listPayload.approvals.some((a) => a.runId === started.runId && a.stageId === 'copy_approval'));

    const ctxRes = await callRo('get_workflow_approval_context', { run_id: started.runId, stage_id: 'copy_approval' });
    const ctxPayload = JSON.parse(ctxRes.content[0]!.text) as { approval: { reviewInputs: Record<string, unknown>; upstreamSummaries: Record<string, unknown> } };
    assert.equal(ctxPayload.approval.reviewInputs['review_summary'], '88/100 Pass');
    assert.ok(ctxPayload.approval.upstreamSummaries['validate_deck_spec']);

    const appCopy = await callRw('approve_workflow_stage', { run_id: started.runId, stage_id: 'copy_approval', status: 'approved', wait_seconds: 10 });
    const appCopyPayload = JSON.parse(appCopy.content[0]!.text) as { pending_approvals?: Array<{ stageId: string; reviewInputs: Record<string, unknown> }> };
    assert.equal(appCopyPayload.pending_approvals?.[0]?.stageId, 'ppt_approval');
    assert.equal(appCopyPayload.pending_approvals?.[0]?.reviewInputs['pptx_artifact'], '/tmp/deck.pptx');

    const appPpt = await callRw('approve_workflow_stage', { run_id: started.runId, stage_id: 'ppt_approval', status: 'approved', wait_seconds: 10 });
    const appPptPayload = JSON.parse(appPpt.content[0]!.text) as { pending_approvals?: Array<{ stageId: string }> };
    assert.equal(appPptPayload.pending_approvals?.[0]?.stageId, 'video_review_approval');

    const appVid = await callRw('approve_workflow_stage', { run_id: started.runId, stage_id: 'video_review_approval', status: 'approved', decisions: { burn_hardsub: true }, wait_seconds: 10 });
    const appVidPayload = JSON.parse(appVid.content[0]!.text) as { run: { status: string; stages: Record<string, { status: string }> } };
    assert.equal(appVidPayload.run.status, 'succeeded');
    assert.equal(appVidPayload.run.stages['burn_final_hardsub']?.status, 'succeeded');
  });
});
