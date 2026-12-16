import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  extractDocxBuffer,
  extractOfficeFile,
  extractPptxBuffer,
  extractXlsxBuffer,
} from '../../dispatcher/adapters/office-ooxml.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { ChatCompletionRequest, InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function mockNormalPlatform() {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: 'mock_normal',
      sample: async () => ({
        pressureLevel: 'normal' as const,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

describe('Office Role Group, Pure-Node OOXML Engine & Google Workspace Presets', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let userRolesDir: string;
  let mcpServersFile: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-office-'));
    workspaceDir = path.join(tmpDir, 'docs-workspace');
    userRolesDir = path.join(tmpDir, 'user-roles');
    mcpServersFile = path.join(tmpDir, 'mcp_servers.yaml');
    await fsp.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    if (dispatcher) {
      await dispatcher.mcpPool.closeAll();
      dispatcher.shutdown();
      dispatcher = null;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('round-trips Word (.docx), Excel (.xlsx), PowerPoint (.pptx), and CSV cleanly in pure Node', async () => {
    // 1. Word (.docx)
    const docxBuf = buildDocxBuffer({
      title: 'Q4 Operating Review',
      subtitle: 'Executive Summary & Action Plan',
      author: 'KestrelDock',
      sections: [
        {
          heading: 'Key Highlights',
          level: 1,
          paragraphs: ['Revenue grew 28% YoY across enterprise accounts.'],
          bullets: ['Closed 14 new enterprise logos', 'Net retention reached 118%'],
          table: {
            headers: ['Region', 'Revenue ($K)', 'YoY'],
            rows: [
              ['APAC', '420', '+31%'],
              ['NA', '680', '+26%'],
            ],
          },
        },
      ],
    });
    const docxParsed = extractDocxBuffer(docxBuf);
    assert.equal(docxParsed.format, 'docx');
    assert.ok(docxParsed.markdown.includes('# Q4 Operating Review'));
    assert.ok(docxParsed.markdown.includes('# Key Highlights'));
    assert.ok(docxParsed.markdown.includes('Revenue grew 28% YoY'));
    assert.ok(docxParsed.markdown.includes('| Region | Revenue ($K) | YoY |'));
    assert.equal(docxParsed.stats['tables'], 1);

    // 2. Excel (.xlsx) with multi-sheet + formulas
    const xlsxBuf = buildXlsxBuffer({
      sheets: [
        {
          name: 'Summary',
          headers: ['Quarter', 'Revenue', 'Cost', 'Profit'],
          rows: [
            ['Q1', 100, 60, '=B2-C2'],
            ['Q2', 140, 75, '=B3-C3'],
            ['Total', '=SUM(B2:B3)', '=SUM(C2:C3)', '=SUM(D2:D3)'],
          ],
        },
        {
          name: 'Flags',
          headers: ['Item', 'Approved'],
          rows: [['Launch', true]],
        },
      ],
    });
    const xlsxParsed = extractXlsxBuffer(xlsxBuf);
    assert.equal(xlsxParsed.format, 'xlsx');
    assert.equal(xlsxParsed.stats['sheets'], 2);
    assert.equal(xlsxParsed.stats['formula_cells'], 5);
    assert.ok(xlsxParsed.markdown.includes('## Sheet: Summary'));
    assert.ok(xlsxParsed.markdown.includes('=SUM(B2:B3)'));
    assert.ok(xlsxParsed.markdown.includes('TRUE'));

    // 3. PowerPoint (.pptx) with slides, tables, and speaker notes
    const pptxBuf = buildPptxBuffer({
      title: 'Product Roadmap 2027',
      slides: [
        {
          title: 'Product Roadmap 2027',
          subtitle: 'Cloud-Steered, Local-Docked Office Workflows',
          notes: 'Welcome everyone and frame the 2027 milestones.',
        },
        {
          title: 'Quarterly Delivery Plan',
          bullets: ['Ship native OOXML engine', 'Connect Google Workspace MCP'],
          table: {
            headers: ['Quarter', 'Milestone'],
            rows: [
              ['Q1', 'Word / Excel / PPT local support'],
              ['Q2', 'Google Docs & Slides live sync'],
            ],
          },
          notes: 'Emphasize zero external runtime dependencies.',
        },
      ],
    });
    const pptxParsed = extractPptxBuffer(pptxBuf);
    assert.equal(pptxParsed.format, 'pptx');
    assert.equal(pptxParsed.stats['slides'], 2);
    assert.equal(pptxParsed.stats['notes_count'], 2);
    assert.ok(pptxParsed.markdown.includes('## Slide 1: Product Roadmap 2027'));
    assert.ok(pptxParsed.markdown.includes('## Slide 2: Quarterly Delivery Plan'));
    assert.ok(pptxParsed.markdown.includes('Ship native OOXML engine'));
    assert.ok(pptxParsed.markdown.includes('Google Docs & Slides live sync'));
    assert.ok(pptxParsed.markdown.includes('Speaker Notes'));

    // 4. CSV extraction via extractOfficeFile
    const csvPath = path.join(workspaceDir, 'metrics.csv');
    await fsp.writeFile(csvPath, 'Team,Score,Notes\n"Core, Eng",95,"On ""track"""\nOps,88,Stable\n', 'utf8');
    const csvParsed = await extractOfficeFile(csvPath);
    assert.equal(csvParsed.format, 'csv');
    assert.equal(csvParsed.stats['total_rows'], 3);
    assert.ok(csvParsed.markdown.includes('Core, Eng'));
    assert.ok(csvParsed.markdown.includes('On "track"'));
  });

  it('registers all 5 built-in office roles + 5 office MCP presets and passes role validation', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
      },
    );
    await dispatcher.init();

    const officeGroup = dispatcher.registry.getGroup('office');
    assert.ok(officeGroup, 'Expected built-in office group');
    assert.equal(officeGroup.enabled, true);

    const expectedRoles = [
      'office/doc_assistant',
      'office/sheet_analyst',
      'office/slide_designer',
      'office/slide_reviewer',
      'office/gworkspace_assistant',
    ];
    for (const id of expectedRoles) {
      const r = dispatcher.registry.requireEnabled(id);
      assert.equal(r.group, 'office');
    }

    assert.equal(dispatcher.registry.requireEnabled('doc_assistant').data_policy, 'local_only');
    assert.equal(dispatcher.registry.requireEnabled('gworkspace_assistant').data_policy, 'cloud_allowed');
    assert.equal(dispatcher.registry.requireEnabled('slide_reviewer').capability, 'vision_inspect');

    // Verify new office MCP presets exist
    const presetIds = dispatcher.mcpPool.listPresets().map((p) => p.id);
    for (const presetId of [
      'google_workspace',
      'google_drive',
      'office_word',
      'office_excel',
      'office_ppt',
    ]) {
      assert.ok(presetIds.includes(presetId), `Expected MCP preset '${presetId}'`);
    }

    // Validate all built-in roles pass cleanly
    const validation = dispatcher.roleManager.validateAll(dispatcher.mcpPool);
    assert.equal(validation.ok, true, `Validation errors: ${validation.errors.join('; ')}`);
  });

  it('executes zero-model tool_runner office_extract over local .docx/.xlsx/.pptx files', async () => {
    await fsp.writeFile(
      path.join(workspaceDir, 'brief.docx'),
      buildDocxBuffer({
        title: 'Launch Brief',
        sections: [{ heading: 'Scope', paragraphs: ['Support Word, Excel, PPT, and Google Docs.'] }],
      }),
    );
    await fsp.writeFile(
      path.join(workspaceDir, 'budget.xlsx'),
      buildXlsxBuffer({
        sheets: [{ name: 'Budget', headers: ['Item', 'Cost'], rows: [['Infra', 5000]] }],
      }),
    );
    await fsp.writeFile(
      path.join(workspaceDir, 'deck.pptx'),
      buildPptxBuffer({
        title: 'Kickoff Deck',
        slides: [{ title: 'Goals', bullets: ['Automate weekly reporting'] }],
      }),
    );

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Extract all local office documents',
      inputs: {
        workspace: workspaceDir,
        tool: 'office_extract',
      },
      wait_seconds: 10,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(view.metrics?.modelCalls, 0);
    assert.equal(view.result?.['tool'], 'office_extract');
    assert.equal((view.result?.['stats'] as Record<string, unknown>)['files_extracted'], 3);

    const chunk = await dispatcher.getArtifact(view.run_id, 'office-extract.md');
    assert.ok(chunk.content.includes('Launch Brief'));
    assert.ok(chunk.content.includes('Infra'));
    assert.ok(chunk.content.includes('Automate weekly reporting'));
  });

  it('runs office roles end-to-end with office_read + office_create_docx/xlsx/pptx producing valid binary artifacts', async () => {
    await fsp.writeFile(
      path.join(workspaceDir, 'sales.xlsx'),
      buildXlsxBuffer({
        sheets: [
          {
            name: 'Sales',
            headers: ['Product', 'Units', 'Price'],
            rows: [
              ['Widget A', 10, 25],
              ['Widget B', 20, 15],
            ],
          },
        ],
      }),
    );

    const seenRequests: ChatCompletionRequest[] = [];
    let callCount = 0;

    const officeMockBackend: InferenceBackend = {
      name: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      apiKey: 'mock',
      isLocal: true,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'paged_ssd',
        dynamic_lora: false,
        native_grammar: false,
      },
      healthCheck: async () => ({
        ok: true,
        backend: 'local_primary',
        driver: 'omlx_openai',
        baseUrl: 'http://127.0.0.1:8800/v1',
        latencyMs: 1,
        models: ['mock-base'],
      }),
      chatCompletion: async (req) => {
        seenRequests.push(req);
        callCount += 1;

        if (callCount === 1) {
          // Turn 1: call office_read + office_create_docx + office_create_xlsx + office_create_pptx
          // (via gworkspace_assistant which has all 3 builders) + attempt path traversal on office_read
          return {
            content: '',
            finishReason: 'tool_calls',
            model: req.model,
            toolCalls: [
              {
                id: 'tc_read',
                type: 'function',
                function: {
                  name: 'office_read',
                  arguments: JSON.stringify({ path: 'sales.xlsx' }),
                },
              },
              {
                id: 'tc_escape',
                type: 'function',
                function: {
                  name: 'office_read',
                  arguments: JSON.stringify({ path: '../etc/passwd' }),
                },
              },
              {
                id: 'tc_docx',
                type: 'function',
                function: {
                  name: 'office_create_docx',
                  arguments: JSON.stringify({
                    filename: 'sales-summary.docx',
                    title: 'Sales Summary Report',
                    sections: [
                      {
                        heading: 'Overview',
                        paragraphs: ['Total sales reached $550 across 2 products.'],
                      },
                    ],
                  }),
                },
              },
              {
                id: 'tc_xlsx',
                type: 'function',
                function: {
                  name: 'office_create_xlsx',
                  arguments: JSON.stringify({
                    filename: 'sales-model.xlsx',
                    sheets: [
                      {
                        name: 'Model',
                        headers: ['Product', 'Revenue'],
                        rows: [
                          ['Widget A', 250],
                          ['Widget B', 300],
                          ['Total', '=SUM(B2:B3)'],
                        ],
                      },
                    ],
                  }),
                },
              },
              {
                id: 'tc_pptx',
                type: 'function',
                function: {
                  name: 'office_create_pptx',
                  arguments: JSON.stringify({
                    filename: 'sales-deck.pptx',
                    title: 'Sales Review Deck',
                    slides: [
                      {
                        title: 'Sales Reached $550',
                        bullets: ['Widget A: $250', 'Widget B: $300'],
                        notes: 'Ready to upload to Google Slides.',
                      },
                    ],
                  }),
                },
              },
            ],
            usage: {
              promptTokens: 200,
              completionTokens: 80,
              cachedTokens: 100,
              reasoningTokens: 0,
              totalTokens: 280,
            },
          };
        }

        return {
          content: JSON.stringify({
            summary: 'Analyzed sales.xlsx and created Word, Excel, and PowerPoint deliverables.',
            sections: [
              {
                title: 'Deliverables',
                content: 'Generated sales-summary.docx, sales-model.xlsx, and sales-deck.pptx.',
              },
            ],
            artifacts: ['sales-summary.docx', 'sales-model.xlsx', 'sales-deck.pptx'],
            notes: ['All artifacts are compatible with Microsoft Office and Google Docs/Sheets/Slides.'],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 320,
            completionTokens: 60,
            cachedTokens: 200,
            reasoningTokens: 0,
            totalTokens: 380,
          },
        };
      },
    };

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const runsDir = path.join(tmpDir, 'runs');
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), runsDir);
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir,
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', officeMockBackend]]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'office/gworkspace_assistant',
      task: 'Analyze sales.xlsx and produce Word, Excel, and Slides deliverables for Google Workspace',
      inputs: { workspace: workspaceDir, paths: ['sales.xlsx'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(seenRequests.length, 2);

    // Pre-pipeline extracted sales.xlsx automatically
    const firstUserMsg = String(seenRequests[0]!.messages[1]!.content);
    assert.ok(firstUserMsg.includes('Widget A'));

    // Verify path traversal attempt on office_read was blocked safely
    const toolMsgs = seenRequests[1]!.messages.filter((m) => m.role === 'tool');
    const escapeMsg = toolMsgs.find((m) => m.tool_call_id === 'tc_escape');
    assert.ok(String(escapeMsg?.content).includes('escapes workspace boundary'));

    // Verify real binary OOXML artifacts were written and can be parsed back cleanly!
    const artifactsDir = path.join(runsDir, view.run_id, 'artifacts');
    const docxReadBack = await extractOfficeFile(path.join(artifactsDir, 'sales-summary.docx'));
    assert.ok(docxReadBack.markdown.includes('Sales Summary Report'));

    const xlsxReadBack = await extractOfficeFile(path.join(artifactsDir, 'sales-model.xlsx'));
    assert.ok(xlsxReadBack.markdown.includes('=SUM(B2:B3)'));

    const pptxReadBack = await extractOfficeFile(path.join(artifactsDir, 'sales-deck.pptx'));
    assert.ok(pptxReadBack.markdown.includes('Sales Reached $550'));
    assert.ok(pptxReadBack.markdown.includes('Ready to upload to Google Slides.'));

    // Verify data_policy guard: local_only office/doc_assistant cannot bind allow_egress google_workspace MCP,
    // while cloud_allowed office/gworkspace_assistant can.
    await dispatcher.mcpPool.saveServer({
      id: 'google_workspace',
      transport: 'stdio',
      command: 'uvx',
      args: ['workspace-mcp'],
      network_policy: 'allow_egress',
    });

    const localDocRole = dispatcher.registry.requireEnabled('office/doc_assistant');
    assert.throws(
      () =>
        dispatcher!.mcpPool.assertRoleBindingsAllowed({
          ...localDocRole,
          mcp_tools: [{ server: 'google_workspace', allow: ['create_doc'] }],
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );

    const cloudGwRole = dispatcher.registry.requireEnabled('office/gworkspace_assistant');
    assert.doesNotThrow(() =>
      dispatcher!.mcpPool.assertRoleBindingsAllowed({
        ...cloudGwRole,
        mcp_tools: [{ server: 'google_workspace', allow: ['create_doc', 'create_presentation'] }],
      }),
    );
  });
});
