import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyReasoningModeOverride } from '../../dispatcher/core/reasoning-override.js';
import type { CapabilityBinding } from '../../dispatcher/core/types.js';

function baseCap(overrides: Partial<CapabilityBinding> = {}): CapabilityBinding {
  return {
    capability: 'general_research',
    backend: 'local_primary',
    model_id: 'test-model',
    adapter: null,
    reasoning_mode: 'off',
    max_context_tokens: 65536,
    max_output_tokens: 16384,
    ...overrides,
  } as CapabilityBinding;
}

test('applyReasoningModeOverride keeps base unchanged when unset or off, and reserves output budget when on', () => {
  const base = baseCap();
  assert.equal(applyReasoningModeOverride(base, undefined), base);
  assert.equal(applyReasoningModeOverride(undefined, 'high'), undefined);

  const off = applyReasoningModeOverride(base, 'off')!;
  assert.equal(off.reasoning_mode, 'off');
  assert.equal(off.max_output_tokens, 16384);

  for (const mode of ['low', 'medium', 'high'] as const) {
    const eff = applyReasoningModeOverride(base, mode)!;
    assert.equal(eff.reasoning_mode, mode);
    assert.equal(eff.max_output_tokens, 32768);
  }

  // Small context: capped at 75% of context window (24000 * 0.75 = 18000).
  const smallCtx = applyReasoningModeOverride(baseCap({ max_context_tokens: 24000, max_output_tokens: 8192 }), 'low')!;
  assert.equal(smallCtx.max_output_tokens, 18000);

  // Never shrinks an already larger max_output_tokens.
  const bigBase = applyReasoningModeOverride(baseCap({ max_context_tokens: 24000, max_output_tokens: 20000 }), 'low')!;
  assert.equal(bigBase.max_output_tokens, 20000);
});

test('task execution engine wires applyReasoningModeOverride into execCtx capability', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'dispatcher/core/dispatcher/execution/task-lifecycle-runner.ts'), 'utf8');
  assert.match(src, /applyReasoningModeOverride\(capability,\s*request\.reasoning_mode\)/);
  assert.match(src, /capability:\s*effectiveExecCapability/);
});
