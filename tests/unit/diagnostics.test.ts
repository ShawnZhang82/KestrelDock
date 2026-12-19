import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDiagnosticBundle, redactDiagnosticValue } from '../../dispatcher/core/diagnostics.js';

describe('P13.6.1 diagnostic bundles', () => {
  it('redacts sensitive keys and common credential-shaped values', () => {
    const result = redactDiagnosticValue({
      apiKey: 'do-not-export-this',
      status: 'Bearer abcdefghijklmnopqrstuvwxyz123456',
      nested: { password: 'hidden' },
    });
    const serialized = JSON.stringify(result.value);
    assert.ok(!serialized.includes('do-not-export-this'));
    assert.ok(!serialized.includes('abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok(serialized.includes('[REDACTED]'));
    assert.ok(result.redactionCount >= 2);
  });

  it('drops fields outside the explicit diagnostic allowlist', () => {
    const result = redactDiagnosticValue({
      scheduler: { queuedTotal: 3, arbitraryPayload: 'must-not-escape' },
      unknownSection: { safeLooking: 'must-not-escape-either' },
    });
    assert.deepEqual(result.value, { scheduler: { queuedTotal: 3 } });
    assert.ok(result.redactionCount >= 2);
  });

  it('bounds recursion, arrays and strings', () => {
    let deep: unknown = 'deep';
    for (let index = 0; index < 10; index += 1) deep = { resource: deep };
    const result = redactDiagnosticValue({
      incidents: Array.from({ length: 130 }, () => ({ id: 'incident-1', resource: deep })),
      scheduler: { queuedTotal: 'x'.repeat(700) },
    });
    assert.equal((result.value as any).incidents.length, 100);
    assert.ok(JSON.stringify(result.value).includes('[DEPTH_LIMIT]'));
    assert.ok(JSON.stringify(result.value).includes('[TRUNCATED]'));
    assert.equal(result.truncated, true);
  });

  it('keeps final UTF-8 JSON within the configured hard byte limit', () => {
    const bundle = buildDiagnosticBundle({
      generatedAt: '2026-12-19T00:00:00.000Z',
      nodeId: 'local-node',
      sections: { recentEvents: Array.from({ length: 100 }, (_, i) => ({ eventKey: `event-${i}`, summaryCode: 'event'.repeat(20) })) },
    }, { maxBytes: 1024 });
    assert.ok(Buffer.byteLength(JSON.stringify(bundle), 'utf8') <= 1024);
    assert.equal(bundle.sizeBytes, Buffer.byteLength(JSON.stringify(bundle), 'utf8'));
    assert.equal(bundle.truncated, true);
  });

  it('rejects invalid size limits and bundle identity', () => {
    const input = { generatedAt: '2026-12-19T00:00:00.000Z', nodeId: 'local-node', sections: {} };
    assert.throws(() => buildDiagnosticBundle(input, { maxBytes: 10 }), RangeError);
    assert.throws(() => buildDiagnosticBundle(input, { maxBytes: 2 * 1024 * 1024 }), RangeError);
    assert.throws(() => buildDiagnosticBundle({ ...input, nodeId: '../bad' }), RangeError);
    assert.throws(() => buildDiagnosticBundle({ ...input, generatedAt: 'not-a-date' }), RangeError);
  });
});
