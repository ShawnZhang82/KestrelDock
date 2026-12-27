import fs from 'node:fs';
import { buildWorkerLogCallback } from './worker-log.js';
import path from 'node:path';
import { appendRotatingLog } from './log-manager.js';
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  type DocxSectionSpec,
  type PptxSlideSpec,
  type XlsxSheetSpec,
} from '../adapters/office-ooxml.js';
import type { StateStore } from './state-store.js';
import { resolveRoleFallbackPlan } from './role-fallback-plans.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type {
  ArtifactEntry,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from './types.js';

const BACKEND_UNAVAILABLE_PATTERNS = [
  /fetch failed/i,
  /econnrefused/i,
  /ehostunreach/i,
  /enotfound/i,
  /enetunreach/i,
  /connection refused/i,
  /socket hang up/i,
  /failed to fetch/i,
  /connect etimedout/i,
  /und_err_connect_timeout/i,
  // Wrong-service HTTP server (e.g. nginx serving static HTML on the default LLM port)
  /error\s*\(HTTP 405\):\s*(?:<!doctype\s+html\b|<html\b|405 not allowed\b)/i,
];

/**
 * Detects whether an error indicates the local LLM inference server is unreachable
 * (e.g. thin cloud hub VPS with no local oMLX/vLLM/llama.cpp process running).
 */
export function isBackendUnavailableError(err: unknown): boolean {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      const code = (cur as Error & { code?: unknown }).code;
      if (typeof code === 'string') parts.push(code);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else if (typeof cur === 'string') {
      parts.push(cur);
      break;
    } else if (typeof cur === 'object' && cur !== null) {
      const rec = cur as Record<string, unknown>;
      if (typeof rec['message'] === 'string') parts.push(rec['message']);
      if (typeof rec['code'] === 'string') parts.push(rec['code']);
      cur = rec['cause'];
    } else {
      break;
    }
  }
  const combined = parts.join(' | ');
  return BACKEND_UNAVAILABLE_PATTERNS.some((re) => re.test(combined));
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

function sanitizeFilename(raw: string, ext: '.docx' | '.xlsx' | '.pptx', fallbackBase: string): string {
  const base = path
    .basename(raw.trim())
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!base) return `${fallbackBase}${ext}`;
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
}

function extractTopicFromTask(task: string): string {
  const cleaned = task
    .replace(/^(请)?(使用|用)?\s*(kdk|kestreldock)?\s*(帮我|给我|帮忙)?\s*(制作|生成|创建|写|做|整理|编写|设计)(一个|一份|一张)?/i, '')
    .replace(/^(please\s+)?(use\s+kdk\s+to\s+|create|make|generate|design|build|write)\s+(a|an)?\s*/i, '')
    .replace(/\s*(的)?\s*(ppt|pptx|演示文稿|幻灯片|汇报|word|docx|文档|报告|excel|xlsx|表格|spreadsheet|presentation|deck|slides|document|report)\s*$/i, '')
    .replace(/^(关于|about)\s*/i, '')
    .trim();
  return cleaned.slice(0, 80) || task.trim().slice(0, 80) || 'Untitled';
}

function extractSourceExcerptLines(prePipelineSummaryText: string, maxLines = 6): string[] {
  if (!prePipelineSummaryText.trim()) return [];
  const ignored = /no local office files|no files matched|^#\s+/i;
  return prePipelineSummaryText
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\s]+/, '').trim())
    .filter((l) => l.length >= 6 && !ignored.test(l))
    .slice(0, maxLines)
    .map((l) => l.slice(0, 140));
}

function getStructuredPayload(ctx: WorkerExecutionContext): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  if (ctx.request.inputs?.extra && typeof ctx.request.inputs.extra === 'object') {
    Object.assign(merged, ctx.request.inputs.extra);
  }
  if (ctx.request.inputs?.tool_args && typeof ctx.request.inputs.tool_args === 'object') {
    Object.assign(merged, ctx.request.inputs.tool_args);
  }
  return merged;
}

function buildDefaultSlides(topic: string, task: string, preLines: string[], zh: boolean): PptxSlideSpec[] {
  if (zh) {
    const slides: PptxSlideSpec[] = [
      {
        title: topic,
        subtitle: 'KestrelDock 零模型原生 OOXML 演示文稿',
        notes: `开场介绍：本演示文稿围绕「${topic}」展开，原始任务需求：${task}`,
      },
      {
        title: '一、主题概览与核心特征',
        subtitle: `认识「${topic}」的独特魅力`,
        bullets: [
          `核心主题：围绕「${topic}」梳理季节/领域特征与整体脉络`,
          '自然与环境表现：气候变化、视觉氛围与代表性意象',
          '人文与生活体验：节气习俗、生活方式与经典场景',
          '内容结构：背景概览 → 亮点解析 → 场景应用 → 总结展望',
        ],
        notes: `简要概括「${topic}」的核心定义与整体印象，引出后续章节。`,
      },
      {
        title: '二、关键亮点与代表元素',
        bullets: [
          '自然风貌与典型景观：突出代表性视觉元素与季节色彩',
          '节气与文化脉络：结合传统节令、饮食习惯与节日氛围',
          '活动与体验推荐：户外体验、室内休闲与热门玩法',
          '观察维度：从感官、文化与生活三个层面立体呈现',
        ],
        table: {
          headers: ['维度', '代表特征', '展示重点'],
          rows: [
            ['自然风貌', '气候与景观变化', '核心视觉与氛围营造'],
            ['人文习俗', '节气、饮食与节日', '故事感与情感共鸣'],
            ['生活体验', '出行、运动与居家', '实用建议与互动亮点'],
          ],
        },
        notes: '结合表格从自然、人文、生活三个维度展开讲解。',
      },
      {
        title: '三、延伸内容与实用参考',
        bullets:
          preLines.length > 0
            ? preLines
            : [
                '实用建议：结合目标受众（科普/校园/商业/旅游）补充具体案例与图片',
                '数据支撑：可进一步补充气温曲线、节气时间表或地域对比数据',
                '视觉升级：在 PowerPoint / Keynote / Google Slides 中一键套用主题配色与实景配图',
              ],
        notes: '本页预留了结合本地素材或业务数据深化的要点。',
      },
      {
        title: '四、总结与后续深化建议',
        subtitle: '感谢聆听 · Q&A',
        bullets: [
          `已完成「${topic}」标准 16:9 PowerPoint (.pptx) 结构化初稿`,
          '支持在 PowerPoint、WPS、Keynote 及 Google Slides 中直接打开与二次编辑',
          '如需更丰富的自定义文案，可在主 Agent 中直接调用 tool_runner (office_create_pptx) 传入完整 slides 数组重生成',
        ],
        notes: '总结核心观点，并引导听众交流或进行内容细化。',
      },
    ];
    return slides;
  }

  return [
    {
      title: topic,
      subtitle: 'Generated by KestrelDock Zero-Model OOXML Engine',
      notes: `Opening slide for "${topic}". Original request: ${task}`,
    },
    {
      title: '1. Overview & Key Themes',
      subtitle: `Core perspective on ${topic}`,
      bullets: [
        `Objective: Present a clear, structured introduction to ${topic}`,
        'Environment & Context: Defining traits, visual identity, and atmosphere',
        'Culture & Experience: Traditions, signature moments, and everyday impact',
        'Deck Flow: Overview -> Key Highlights -> Details -> Summary',
      ],
      notes: `Introduce the scope and core themes of ${topic}.`,
    },
    {
      title: '2. Signature Highlights',
      bullets: [
        'Visual & Environmental Signatures: Iconic imagery and sensory cues',
        'Cultural & Seasonal Moments: Traditions, cuisine, and gatherings',
        'Experiences & Activities: Outdoor exploration and indoor comfort',
      ],
      table: {
        headers: ['Dimension', 'Key Element', 'Presentation Focus'],
        rows: [
          ['Atmosphere', 'Climate & scenery', 'Visual storytelling'],
          ['Culture', 'Traditions & festivals', 'Human connection'],
          ['Experience', 'Activities & lifestyle', 'Actionable highlights'],
        ],
      },
      notes: 'Walk through the three core dimensions summarized in the table.',
    },
    {
      title: '3. Supporting Notes & Local Material',
      bullets:
        preLines.length > 0
          ? preLines
          : [
              'Tailor examples and photography to your target audience',
              'Enrich with regional statistics, timelines, or case studies',
              'Open directly in PowerPoint, Keynote, or Google Slides for custom styling',
            ],
      notes: 'Incorporate source material or audience-specific data here.',
    },
    {
      title: '4. Summary & Next Steps',
      subtitle: 'Thank You · Q&A',
      bullets: [
        `Ready-to-open 16:9 PowerPoint (.pptx) created for "${topic}"`,
        'Fully compatible with PowerPoint, Keynote, WPS, and Google Slides',
        'Tip: Call tool_runner with tool="office_create_pptx" and custom slides JSON for bespoke copy without a local LLM',
      ],
      notes: 'Wrap up key takeaways and invite questions.',
    },
  ];
}

function buildDefaultDocSections(topic: string, task: string, preLines: string[], zh: boolean): DocxSectionSpec[] {
  if (zh) {
    return [
      {
        heading: '一、文档概览',
        level: 1,
        paragraphs: [
          `本文档围绕「${topic}」整理生成，用于满足以下任务需求：${task}`,
          '当前 KestrelDock 节点未运行本地大模型推理服务，已通过零模型原生 OOXML 引擎自动生成结构化 Word (.docx) 文档，可直接下载打开或由主 Agent 传入完整章节内容精修。',
        ],
      },
      {
        heading: '二、核心内容框架',
        level: 1,
        bullets: [
          `主题背景与核心定位：明确「${topic}」的目标受众与核心价值`,
          '关键要点与细节展开：按逻辑层次呈现核心事实、特征与案例',
          '风险提示与注意事项：标注需要补充核对的数据或素材',
        ],
      },
      ...(preLines.length > 0
        ? [
            {
              heading: '三、本地提取素材摘要',
              level: 1 as const,
              bullets: preLines,
            },
          ]
        : []),
      {
        heading: preLines.length > 0 ? '四、后续行动建议' : '三、后续行动建议',
        level: 1,
        table: {
          headers: ['阶段', '建议动作', '说明'],
          rows: [
            ['内容审阅', '补充具体业务数据与案例', '可直接在 Word / Google Docs 中编辑'],
            ['精细重生成', '调用 tool_runner (office_create_docx)', '传入完整 sections JSON 零模型直出'],
          ],
        },
      },
    ];
  }

  return [
    {
      heading: '1. Executive Summary',
      level: 1,
      paragraphs: [
        `Structured document prepared for "${topic}" based on request: ${task}`,
        'Generated directly by KestrelDock zero-model OOXML engine because no local LLM inference server was active on this node.',
      ],
    },
    {
      heading: '2. Core Outline',
      level: 1,
      bullets: [
        `Background & Objectives for ${topic}`,
        'Key Findings, Highlights, and Supporting Details',
        'Recommendations and Next Steps',
      ],
    },
    ...(preLines.length > 0
      ? [
          {
            heading: '3. Extracted Local Material',
            level: 1 as const,
            bullets: preLines,
          },
        ]
      : []),
    {
      heading: preLines.length > 0 ? '4. Next Steps' : '3. Next Steps',
      level: 1,
      table: {
        headers: ['Step', 'Action', 'Notes'],
        rows: [
          ['Review', 'Refine narrative and figures', 'Editable in Word / Google Docs'],
          ['Customize', 'Call tool_runner (office_create_docx)', 'Pass rich sections JSON directly'],
        ],
      },
    },
  ];
}

function buildDefaultSheets(topic: string, preLines: string[], zh: boolean): XlsxSheetSpec[] {
  if (zh) {
    return [
      {
        name: '汇总概览',
        headers: ['项目', '说明', '数量'],
        rows: [
          ['主题', topic, 1],
          ['提取素材条目', preLines.length > 0 ? '已附于素材明细表' : '待补充业务数据', preLines.length],
          ['合计', '自动公式汇总', '=SUM(C2:C3)'],
        ],
      },
      {
        name: '明细数据',
        headers: ['序号', '内容摘要', '状态'],
        rows:
          preLines.length > 0
            ? preLines.map((line, idx) => [idx + 1, line, '已提取'])
            : [[1, `${topic} - 初始结构模板（可由 tool_runner/office_create_xlsx 传入完整数据表）`, '待填充']],
      },
    ];
  }
  return [
    {
      name: 'Summary',
      headers: ['Item', 'Description', 'Count'],
      rows: [
        ['Topic', topic, 1],
        ['Extracted Lines', preLines.length > 0 ? 'See Details sheet' : 'Ready for data input', preLines.length],
        ['Total', 'Formula rollup', '=SUM(C2:C3)'],
      ],
    },
    {
      name: 'Details',
      headers: ['Index', 'Excerpt', 'Status'],
      rows:
        preLines.length > 0
          ? preLines.map((line, idx) => [idx + 1, line, 'Extracted'])
          : [[1, `${topic} - baseline workbook template`, 'Pending']],
    },
  ];
}

function buildSchemaCompatibleFallbackResult(
  ctx: WorkerExecutionContext,
  summary: string,
  sections: Array<{ title: string; content: string }>,
  artifacts: ArtifactEntry[],
  notes: string[],
): Record<string, unknown> {
  const schemaTitle = String(ctx.resultSchema?.['title'] ?? '');
  const artifactNames = artifacts.map((a) => a.name);

  switch (schemaTitle) {
    case 'ScoutResult':
      return {
        summary,
        // Run artifacts are attached separately; they are not workspace source-file findings.
        findings: [],
        dependencies: [],
        open_questions: notes,
      };
    case 'ReviewerResult':
      return {
        verdict: 'comment',
        summary,
        findings: [],
        // Run artifacts are attached separately; they are not workspace source files.
        checked_files: [],
      };
    case 'ResearcherResult':
      return {
        summary,
        key_points: sections.map((s) => `${s.title}: ${s.content}`),
        citations: artifacts.map((a) => ({
          path: a.relativePath,
          line_start: null,
          line_end: null,
          excerpt: `Deterministic local artifact '${a.name}' ready for steering agent review.`,
        })),
        gaps: notes,
      };
    case 'WriterResult':
      return {
        summary,
        changed_files: [],
        verification: {
          patch_scope_ok: true,
          lint_and_test_ok: false,
          notes: 'Context-only fallback: no implementation or project verification was performed.',
        },
        patch_artifact: null,
        approval_status: 'pending_approval',
        notes,
      };
    case 'TesterResult':
      return {
        passed: false,
        command: 'zero-model-fallback',
        exit_code: 0,
        summary,
        failed_tests: [],
        root_causes: [],
        suggested_fixes: notes,
      };
    case 'UIInspectorResult':
      return {
        summary,
        inspected_images: ctx.request.inputs?.paths ?? [],
        issues: [],
        detected_text: notes,
      };
    default:
      return {
        summary,
        sections:
          sections.length > 0
            ? sections
            : [{ title: 'Execution Details', content: summary }],
        ...(artifactNames.length > 0 ? { artifacts: artifactNames } : {}),
        notes,
      };
  }
}

/**
 * Executes a deterministic zero-model fallback when a node has no running local LLM
 * inference server (and no healthy federated compute peer could take the task).
 *
 * - For office roles (`slide_designer`, `doc_assistant`, `sheet_analyst`, `gworkspace_assistant`):
 *   compiles a genuine, valid OOXML `.pptx` / `.docx` / `.xlsx` artifact directly in pure Node.
 * - For read-only analysis/research roles:
 *   preserves collected `pre_pipeline` local evidence and returns a valid schema-compliant payload
 *   so the steering cloud LLM (e.g. Gemini Web) can continue seamlessly without hitting a dead end.
 */
export async function runZeroModelFallback(
  ctx: WorkerExecutionContext,
  stateStore: StateStore,
  originalError: string,
): Promise<WorkerExecutionOutput> {
  const start = Date.now();
  originalError = redactSensitiveText(originalError).slice(0, 300);
  const zh = hasCjk(ctx.request.task);
  const topic = extractTopicFromTask(ctx.request.task);
  const preLines = extractSourceExcerptLines(ctx.prePipelineSummaryText);
  const payload = getStructuredPayload(ctx);
  const artifacts: ArtifactEntry[] = [];

  await appendRotatingLog(
    path.join(ctx.runDir, 'worker.log'),
    `[dispatcher] Local inference backend unreachable (${originalError}); engaging zero-model native fallback for role '${ctx.role.id}'.\n`,
    'utf8', {}, buildWorkerLogCallback(ctx));
  ctx.onEvent({
    type: 'worker_fallback',
    from: 'local_backend_offline',
    to: 'zero_model_fallback',
    reason: 'backend_unreachable',
    originalError,
  });

  const canPptx = ctx.role.tools.includes('office_create_pptx') || ctx.role.name === 'slide_designer';
  const canDocx =
    ctx.role.tools.includes('office_create_docx') ||
    ctx.role.name === 'doc_assistant' ||
    ctx.role.name === 'gworkspace_assistant';
  const canXlsx = ctx.role.tools.includes('office_create_xlsx') || ctx.role.name === 'sheet_analyst';
  const officeKind = canPptx ? 'pptx' as const : canDocx ? 'docx' as const : canXlsx ? 'xlsx' as const : null;
  const hasStructuredInput = canPptx
    ? Array.isArray(payload['slides']) && payload['slides'].length > 0
    : canDocx
      ? Array.isArray(payload['sections']) && payload['sections'].length > 0
      : canXlsx
        ? Array.isArray(payload['sheets']) && payload['sheets'].length > 0
        : false;
  const fallbackPlan = resolveRoleFallbackPlan({
    roleId: ctx.role.id,
    officeKind,
    hasStructuredInput,
    declaredPlan: ctx.role.fallback_plan ?? null,
    writeAccess: ctx.role.write_access,
  });

  let summary = '';
  const sections: Array<{ title: string; content: string }> = [];
  const notes: string[] = [
    zh
      ? `当前节点未运行本地 LLM 推理服务（${originalError}），已自动启用零模型原生执行引擎完成任务。`
      : `Local LLM inference backend was offline (${originalError}); completed via zero-model native fallback.`,
  ];

  if (canPptx) {
    const filename = sanitizeFilename(
      typeof payload['filename'] === 'string' ? payload['filename'] : `${topic}.pptx`,
      '.pptx',
      'presentation',
    );
    const title = typeof payload['title'] === 'string' && payload['title'].trim()
      ? payload['title'].trim()
      : topic;
    const slides =
      Array.isArray(payload['slides']) && payload['slides'].length > 0
        ? (payload['slides'] as PptxSlideSpec[])
        : buildDefaultSlides(title, ctx.request.task, preLines, zh);

    const buf = buildPptxBuffer({ title, slides });
    const art = await stateStore.writeArtifact(
      ctx.runId,
      filename,
      buf,
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    artifacts.push(art);
    summary = zh
      ? `已通过零模型原生 OOXML 引擎生成 PowerPoint 演示文稿「${art.name}」（共 ${slides.length} 页，${art.sizeBytes} bytes）。`
      : `Created PowerPoint deck '${art.name}' (${slides.length} slides, ${art.sizeBytes} bytes) via zero-model OOXML engine.`;
    sections.push({
      title: zh ? '生成的幻灯片大纲' : 'Generated Slide Outline',
      content: slides.map((s, i) => `${i + 1}. ${s.title}${s.subtitle ? ` — ${s.subtitle}` : ''}`).join('\n'),
    });
    notes.push(
      zh
        ? `提示：如需写入由云端主模型（如 Gemini Web）定制的更丰富文案，可直接调用 dispatch_task(role="tool_runner", inputs={ tool: "office_create_pptx", tool_args: { filename: "${filename}", title: "${title}", slides: [...] } })，无需本地大模型即可毫秒级生成。`
        : `Tip: To author bespoke slide copy directly from the steering LLM without a local model, call dispatch_task(role="tool_runner", inputs={ tool: "office_create_pptx", tool_args: { filename: "${filename}", title: "${title}", slides: [...] } }).`,
    );
  } else if (canDocx) {
    const filename = sanitizeFilename(
      typeof payload['filename'] === 'string' ? payload['filename'] : `${topic}.docx`,
      '.docx',
      'document',
    );
    const title = typeof payload['title'] === 'string' && payload['title'].trim()
      ? payload['title'].trim()
      : topic;
    const docSections =
      Array.isArray(payload['sections']) && payload['sections'].length > 0
        ? (payload['sections'] as DocxSectionSpec[])
        : buildDefaultDocSections(title, ctx.request.task, preLines, zh);

    const buf = buildDocxBuffer({
      title,
      subtitle: typeof payload['subtitle'] === 'string' ? payload['subtitle'] : undefined,
      author: typeof payload['author'] === 'string' ? payload['author'] : 'KestrelDock',
      sections: docSections,
    });
    const art = await stateStore.writeArtifact(
      ctx.runId,
      filename,
      buf,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    artifacts.push(art);
    summary = zh
      ? `已通过零模型原生 OOXML 引擎生成 Word 文档「${art.name}」（共 ${docSections.length} 个章节，${art.sizeBytes} bytes）。`
      : `Created Word document '${art.name}' (${docSections.length} sections, ${art.sizeBytes} bytes) via zero-model OOXML engine.`;
    sections.push({
      title: zh ? '文档结构' : 'Document Structure',
      content: docSections.map((s, i) => `${i + 1}. ${s.heading ?? `Section ${i + 1}`}`).join('\n'),
    });
    notes.push(
      zh
        ? `提示：如需自定义正文段落与表格，可直接调用 dispatch_task(role="tool_runner", inputs={ tool: "office_create_docx", tool_args: { filename: "${filename}", title: "${title}", sections: [...] } })。`
        : `Tip: Call dispatch_task(role="tool_runner", inputs={ tool: "office_create_docx", tool_args: { filename: "${filename}", title: "${title}", sections: [...] } }) for custom cloud-authored copy.`,
    );
  } else if (canXlsx) {
    const filename = sanitizeFilename(
      typeof payload['filename'] === 'string' ? payload['filename'] : `${topic}.xlsx`,
      '.xlsx',
      'workbook',
    );
    const sheets =
      Array.isArray(payload['sheets']) && payload['sheets'].length > 0
        ? (payload['sheets'] as XlsxSheetSpec[])
        : buildDefaultSheets(topic, preLines, zh);

    const buf = buildXlsxBuffer({ sheets });
    const art = await stateStore.writeArtifact(
      ctx.runId,
      filename,
      buf,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    artifacts.push(art);
    summary = zh
      ? `已通过零模型原生 OOXML 引擎生成 Excel 工作簿「${art.name}」（共 ${sheets.length} 个工作表，${art.sizeBytes} bytes）。`
      : `Created Excel workbook '${art.name}' (${sheets.length} sheet(s), ${art.sizeBytes} bytes) via zero-model OOXML engine.`;
    sections.push({
      title: zh ? '工作表列表' : 'Workbook Sheets',
      content: sheets.map((s, i) => `${i + 1}. ${s.name} (${s.rows.length} rows)`).join('\n'),
    });
    notes.push(
      zh
        ? `提示：如需写入自定义多表与公式，可直接调用 dispatch_task(role="tool_runner", inputs={ tool: "office_create_xlsx", tool_args: { filename: "${filename}", sheets: [...] } })。`
        : `Tip: Call dispatch_task(role="tool_runner", inputs={ tool: "office_create_xlsx", tool_args: { filename: "${filename}", sheets: [...] } }) for custom multi-sheet data.`,
    );
  } else {
    const contextBody = [
      `# Zero-Model Local Context (${ctx.role.id})`,
      '',
      `- Task: ${ctx.request.task}`,
      `- Workspace: ${ctx.workspace.workdir}`,
      `- Pre-pipeline Artifacts: ${ctx.prePipelineArtifacts.map((a) => a.name).join(', ') || '(none)'}`,
      '',
      ctx.prePipelineSummaryText.trim() ||
        'No pre-pipeline output was produced. Use tool_runner (repo_snapshot, rg_search, git_diff_bundle, office_extract) or attach a federated compute node with a local LLM backend.',
    ].join('\n');
    const ctxArt = await stateStore.writeArtifact(
      ctx.runId,
      'zero-model-context.md',
      contextBody,
      'text/markdown; charset=utf-8',
    );
    artifacts.push(ctxArt);
    summary = zh
      ? `当前节点无本地 LLM 推理服务，已通过零模型降级模式收集本地上下文并输出产物「${ctxArt.name}」，主 Agent 可直接读取分析或将算力节点联邦接入本 Hub。`
      : `Local LLM backend unavailable; collected deterministic local context in '${ctxArt.name}' via zero-model fallback for the steering agent.`;
    sections.push({
      title: zh ? '已收集的本地上下文' : 'Collected Local Context',
      content: (ctx.prePipelineSummaryText.trim() || summary).slice(0, 2000),
    });
  }

  const allOutArtifacts = [...ctx.prePipelineArtifacts, ...artifacts];
  const structuredResult = buildSchemaCompatibleFallbackResult(
    ctx,
    summary,
    sections,
    allOutArtifacts,
    notes,
  );

  return {
    rawText: JSON.stringify(structuredResult, null, 2),
    structuredResult,
    artifacts,
    metrics: {
      runtimeMs: Date.now() - start,
      turns: 1,
      toolCalls: artifacts.length,
      modelCalls: 0,
    },
    fulfillment: fallbackPlan.fulfillment,
    degradationReason: originalError,
    fallbackPlanId: fallbackPlan.id,
    sandboxed: false,
    sandboxType: 'zero_model_fallback',
  };
}
