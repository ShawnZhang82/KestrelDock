import assert from 'node:assert/strict';
import test from 'node:test';
import {
  foldStaleToolMessages,
  summarizeDelegationResultForTool,
} from '../../dispatcher/core/delegation-result-budget.js';

test('summarizeDelegationResultForTool bounds huge child results and summaries while preserving findings', () => {
  const hugeFindings = Array.from({ length: 30 }, (_, i) => ({
    severity: i % 2 === 0 ? 'high' : 'low',
    path: `src/file_${i}.ts`,
    line_start: i + 1,
    title: `问题标题 ${i} ${'x'.repeat(400)}`,
    detail: 'D'.repeat(3000),
    recommendation: 'R'.repeat(900),
  }));
  const payload: Record<string, unknown> = {
    ok: true,
    decision: 'approved',
    runId: 'run_child_123',
    status: 'succeeded',
    summary: '总结开头 ' + 'S'.repeat(10_000),
    result: { summary: '内部摘要', findings: hugeFindings, extraBlob: 'B'.repeat(30_000) },
  };
  const snapshot = JSON.stringify(payload);
  const out = summarizeDelegationResultForTool(payload);
  const serialized = JSON.stringify(out);
  assert.ok(serialized.length <= 6000, `serialized length ${serialized.length} must be <= 6000`);
  assert.equal(out['decision'], 'approved');
  assert.equal(out['run_id'], 'run_child_123');
  assert.equal(typeof out['summary'], 'string');
  assert.ok(String(out['summary']).length <= 1500);
  const findings = out['findings'] as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(findings) && findings.length > 0 && findings.length <= 8);
  assert.ok(String(findings[0]?.['title']).length <= 160);
  assert.ok(String(findings[0]?.['recommendation']).length <= 240);
  assert.equal(findings[0]?.['detail'], undefined, 'finding detail body must be omitted from bounded tool context');
  assert.equal(out['result_truncated'], true);
  assert.deepEqual(out['report_ref'], { run_id: 'run_child_123', endpoint: '/api/tasks/run_child_123' });
  assert.equal(JSON.stringify(payload), snapshot, 'input must not be mutated');
});

test('summarizeDelegationResultForTool caps non-findings result preview and preserves proposed decision', () => {
  const out = summarizeDelegationResultForTool({
    ok: false,
    decision: 'denied',
    summary: 'denied summary',
    result: { blob: 'z'.repeat(20_000) },
    errorCode: 'policy_denied',
    errorMessage: 'E'.repeat(3000),
  });
  assert.ok(JSON.stringify(out).length <= 6000);
  assert.equal(out['result_truncated'], true);
  assert.ok(typeof out['result_preview'] === 'string' && (out['result_preview'] as string).length <= 1200);
  assert.ok(String(out['error_message']).length <= 500);

  const proposed = summarizeDelegationResultForTool({
    ok: true,
    decision: 'proposed',
    proposalId: 'sp_test_123',
    status: 'awaiting_user_confirmation',
    result: { ignored: 'x'.repeat(10_000) },
    summary: 'S'.repeat(4000),
  });
  assert.equal(proposed['decision'], 'proposed');
  assert.equal(proposed['proposal_id'], 'sp_test_123');
  assert.ok(JSON.stringify(proposed).length <= 1000);
});

test('foldStaleToolMessages folds only old large tool outputs above trigger, idempotently and preserving pairing', () => {
  const toolMsg = (id: string, content: string) => ({ role: 'tool', tool_call_id: id, name: 'read', content });
  const smallOld = toolMsg('t_small', 'small');
  const largeOld = Array.from({ length: 6 }, (_, i) => toolMsg(`t_old_${i}`, `${i}:` + 'A'.repeat(5000)));
  const recentLarge = Array.from({ length: 6 }, (_, i) => toolMsg(`t_recent_${i}`, `R${i}:` + 'B'.repeat(4000)));

  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'user' },
    smallOld,
    ...largeOld,
    ...recentLarge,
  ];

  // Below trigger: triggerChars = 50000, foldable excess = 6 * (5000 - 1200) = 22800 -> no fold
  const below = foldStaleToolMessages(messages, { keepRecent: 6, minFoldChars: 1200, triggerChars: 50_000 });
  assert.equal(below.foldedCount, 0);
  assert.equal(below.messages, messages);

  const folded = foldStaleToolMessages(messages, { keepRecent: 6, minFoldChars: 1200, triggerChars: 12_000 });
  assert.equal(folded.foldedCount, 6);
  assert.ok(folded.savedChars > 10_000);
  assert.equal(folded.messages.length, messages.length);
  assert.equal(folded.messages[0], messages[0]);
  assert.equal(folded.messages[2], smallOld, 'small old tool output must remain untouched');

  const toolMessages = folded.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(
    toolMessages.map((m) => (m as { tool_call_id?: string }).tool_call_id),
    toolMessagesOriginalIds(messages),
    'tool_call_id order and pairing preserved',
  );
  for (let i = 0; i < largeOld.length; i++) {
    const foldedContent = String((toolMessages[i + 1] as { content: string }).content);
    assert.ok(foldedContent.startsWith('[Archived tool output | tool=read | chars='), foldedContent.slice(0, 80));
    assert.ok(foldedContent.length < 300);
  }
  for (const m of recentLarge) {
    assert.ok(folded.messages.some((fm) => fm === m), 'recent tool message object must be untouched');
  }

  const secondPass = foldStaleToolMessages(folded.messages, { keepRecent: 6, minFoldChars: 1200, triggerChars: 100 });
  assert.equal(secondPass.foldedCount, 0, 'second pass must be idempotent even with tiny trigger');
  assert.equal(secondPass.messages, folded.messages);
});

function toolMessagesOriginalIds(messages: Array<{ role: string; tool_call_id?: string }>): string[] {
  return messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id ?? '');
}
