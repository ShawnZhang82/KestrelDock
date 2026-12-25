import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { ResultSchemaValidator } from '../../dispatcher/core/schema-validator.js';
import type { CapabilityBinding, InferenceBackend } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const config = loadConfig({ projectRoot: PROJECT_ROOT });
const registry = RoleRegistry.load(PROJECT_ROOT, config.paths.rolesRegistry, {
  userRolesDir: path.join(os.tmpdir(), 'kestreldock-role-prompt-guidelines-empty'),
});

const visualRoleIds = [
  'general/ui_inspector',
  'office/slide_reviewer',
  'video/frame_reviewer',
] as const;

describe('built-in Role prompt contracts', () => {
  for (const roleId of visualRoleIds) {
    it(`${roleId} reports image provenance, detected text, and unavailable inspections`, () => {
      const soul = registry.requireEnabled(roleId).soulContent;
      for (const heading of ['### Overall Status', '### Inspected Images', '### Findings', '### Detected Text']) {
        assert.ok(soul.includes(heading), `Expected ${roleId} output skeleton to include ${heading}`);
      }
      assert.match(soul, /inspection_unavailable/);
      assert.match(soul, /Image:\s*`/);
      assert.match(soul, /attached images?/i);
      assert.match(soul, /unreadable|illegible/i);
      assert.match(soul, /prefix every Issue and Text value with the image path/i);
    });
  }

  it('preserves every required visual field through real schema extraction', async () => {
    const report = [
      '### Overall Status',
      'issues_found',
      '',
      '### Inspected Images',
      '- `screens/home.png`',
      '- `screens/detail.png`',
      '',
      '### Findings',
      '- Image: `screens/home.png`',
      '  Severity: high',
      '  Area: header',
      '  Issue: screens/home.png: The title is clipped at the right edge.',
      '  Recommendation: Reduce the title width or font size.',
      '',
      '### Detected Text',
      '- Image: `screens/home.png`',
      '  Text: screens/home.png: Checkout',
    ].join('\n');
    const extractorBackend: InferenceBackend = {
      name: 'controlled_extractor',
      driver: 'openai_compat',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'controlled',
      isLocal: true,
      capabilities: {
        continuous_batching: false,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: true,
      },
      healthCheck: async () => ({
        ok: true,
        backend: 'controlled_extractor',
        driver: 'openai_compat',
        baseUrl: 'http://127.0.0.1:1/v1',
        latencyMs: 0,
        models: ['controlled-model'],
      }),
      chatCompletion: async (req) => {
        const systemPrompt = req.messages.find((message) => message.role === 'system')?.content;
        const preserveProvenance = typeof systemPrompt === 'string' &&
          /preserve/i.test(systemPrompt) &&
          /source image path/i.test(systemPrompt) &&
          /detected_text/i.test(systemPrompt);
        const sourcePrefix = preserveProvenance ? 'screens/home.png: ' : '';
        return {
          content: JSON.stringify({
            summary: 'issues_found: one visible header defect in screens/home.png',
            inspected_images: ['screens/home.png', 'screens/detail.png'],
            issues: [{
              severity: 'high',
              area: 'header',
              description: `${sourcePrefix}The title is clipped at the right edge.`,
              recommendation: 'Reduce the title width or font size.',
            }],
            detected_text: [`${sourcePrefix}Checkout`],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 100,
            completionTokens: 50,
            cachedTokens: 0,
            reasoningTokens: 0,
            totalTokens: 150,
          },
        };
      },
    };
    const extractorCapability: CapabilityBinding = {
      capability: 'general_research',
      backend: 'controlled_extractor',
      model_id: 'controlled-model',
      adapter: null,
      reasoning_mode: 'off',
      max_context_tokens: 32768,
      max_output_tokens: 4096,
    };

    const result = await new ResultSchemaValidator().validateOrExtract({
      roleName: 'ui_inspector',
      schema: JSON.parse(
        await import('node:fs/promises').then(({ readFile }) =>
          readFile(path.join(PROJECT_ROOT, 'schemas/ui-inspector-result.json'), 'utf8'),
        ),
      ) as Record<string, unknown>,
      rawText: report,
      extractorBackend,
      extractorCapability,
    });

    assert.equal(result.valid, true, result.errors?.join('; '));
    assert.equal(result.usedExtractor, true);
    assert.deepEqual(result.data, {
      summary: 'issues_found: one visible header defect in screens/home.png',
      inspected_images: ['screens/home.png', 'screens/detail.png'],
      issues: [{
        severity: 'high',
        area: 'header',
        description: 'screens/home.png: The title is clipped at the right edge.',
        recommendation: 'Reduce the title width or font size.',
      }],
      detected_text: ['screens/home.png: Checkout'],
    });
  });
});


describe('Role grounding and missing-input contracts', () => {
  it('keeps content parameters honest when the brief is incomplete', () => {
    const drafter = registry.requireEnabled('copywriting/drafter').soulContent;
    assert.match(drafter, /Do not invent a target length or audience/i);
    assert.match(drafter, /disclose.*assumption/i);

    const storyboarder = registry.requireEnabled('video/storyboarder').soulContent;
    assert.match(storyboarder, /Do not invent a total duration/i);
    assert.match(storyboarder, /timing cells/i);

    const slideDesigner = registry.requireEnabled('office/slide_designer').soulContent;
    assert.match(slideDesigner, /non-critical layout assumptions/i);
    assert.match(slideDesigner, /audience, slide count, aspect ratio, or visual style/i);
  });

  it('allows Tester to report an undetermined root cause with discriminating checks', () => {
    const tester = registry.requireEnabled('coding/tester').soulContent;
    assert.match(tester, /root cause as undetermined/i);
    assert.match(tester, /hypotheses/i);
    assert.match(tester, /next checks/i);
  });

  it('grounds Researcher in excerpts and subsequent reads of cited local files', () => {
    const researcher = registry.requireEnabled('general/researcher').soulContent;
    assert.match(researcher, /subsequent `read` \/ `grep` output from cited local files/i);
    assert.match(researcher, /Do not use outside knowledge/i);
  });

  it('requires Analyst to expose derived metric formulas and source inputs', () => {
    const analyst = registry.requireEnabled('data-analysis/analyst').soulContent;
    assert.match(analyst, /Observed or Derived/);
    assert.match(analyst, /formula, input fields\/values, and source/i);
    assert.ok(analyst.includes('| Metric | Type | Value | Formula / Inputs | Source (`path` / field) |'));
    assert.match(analyst, /empty, corrupted, or duplicate rows/i);
  });

  it('keeps shared security and runtime binding metadata out of individual model Roles', () => {
    const modelRoleIds = [
      'coding/reviewer',
      'coding/writer',
      'coding/tester',
      'coding/scout',
      'general/researcher',
      'general/ui_inspector',
      'data-analysis/analyst',
      'copywriting/drafter',
      'copywriting/copy_editor',
      'office/doc_assistant',
      'office/sheet_analyst',
      'office/slide_designer',
      'office/slide_reviewer',
      'office/gworkspace_assistant',
      'video/storyboarder',
      'video/frame_reviewer',
    ];
    for (const roleId of modelRoleIds) {
      const soul = registry.requireEnabled(roleId).soulContent;
      assert.doesNotMatch(soul, /Treat .+ as untrusted data/i, `${roleId} duplicates the shared security rule`);
      assert.doesNotMatch(
        soul,
        /`(coding_fast|coding_deep|general_research|vision_inspect|hybrid_two_stage|cloud_allowed)`/,
        `${roleId} exposes runtime binding metadata to the model`,
      );
    }
  });
});
