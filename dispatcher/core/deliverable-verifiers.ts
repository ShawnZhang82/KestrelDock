import fs from 'node:fs';
import path from 'node:path';
import type { HtmlArtifactVerification } from './html-artifact-verifier.js';
import {
  loadProjectVerificationSpec,
  validateVerificationSpec,
} from './project-verification.js';
import { redactSensitiveText } from './secret-hygiene.js';

export type VerificationSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface VerificationFinding {
  id: string;
  verifierId: string;
  severity: VerificationSeverity;
  location: string;
  expected: string;
  observed: string;
  reproHint?: string;
}

export interface DeliverableVerificationReport {
  ok: boolean;
  verifiers: string[];
  passedChecks: string[];
  findings: VerificationFinding[];
  blockingCount: number;
  summary: string;
}

export interface DeliverableVerificationInput {
  workspaceDir?: string | null;
  targetRelPaths?: string[];
  reportText?: string;
  htmlVerification?: HtmlArtifactVerification | null;
  htmlTargetRel?: string | null;
  expectMotion?: boolean;
  checkProjectContract?: boolean;
}

const MAX_VERIFY_FILE_BYTES = 2 * 1024 * 1024;
const TEXT_VERIFY_EXTS = new Set([
  '.md', '.txt', '.html', '.htm', '.json', '.yaml', '.yml',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.py', '.sh',
]);

const KNOWN_SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|md|html?|css|py|sh|go|rs|java|sql|toml|tla)$/i;
const PLACEHOLDER_LINE_RE = /^\s*(?:[-*]\s*)?(?:TODO|FIXME|TBD)\s*[:：]|\[(?:INSERT|FILL|PLACEHOLDER)[^\]]*\]/i;

function containsPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveFileInsideWorkspace(
  workspaceDir: string,
  candidatePath: string,
): { ok: true; absPath: string; relPath: string } | { ok: false; reason: 'outside' | 'not_found' | 'not_file' } {
  try {
    const realRoot = fs.realpathSync(path.resolve(workspaceDir));
    const joined = path.isAbsolute(candidatePath)
      ? path.resolve(candidatePath)
      : path.resolve(realRoot, candidatePath);
    if (!containsPath(realRoot, joined)) {
      return { ok: false, reason: 'outside' };
    }
    if (!fs.existsSync(joined)) {
      return { ok: false, reason: 'not_found' };
    }
    const realTarget = fs.realpathSync(joined);
    if (!containsPath(realRoot, realTarget)) {
      return { ok: false, reason: 'outside' };
    }
    const st = fs.statSync(realTarget);
    if (!st.isFile()) {
      return { ok: false, reason: 'not_file' };
    }
    return {
      ok: true,
      absPath: realTarget,
      relPath: path.relative(realRoot, realTarget).replace(/\\/g, '/'),
    };
  } catch {
    return { ok: false, reason: 'not_found' };
  }
}

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '');
}

interface CitationRef {
  rawPath: string;
  lineStart?: number;
  lineEnd?: number;
  sourceKind: 'file_url' | 'inline_path';
}

export function extractWorkspaceCitations(reportText: string): CitationRef[] {
  if (!reportText) return [];
  const refs: CitationRef[] = [];
  const seen = new Set<string>();
  const add = (ref: CitationRef) => {
    const key = `${ref.rawPath}#${ref.lineStart ?? ''}-${ref.lineEnd ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  // 1. file:///abs/path(#L10(-L20))?
  const fileUrlRe = /file:\/\/([^\s)\]"'<>#]+)(?:#L(\d+)(?:-L?(\d+))?)?/g;
  for (const m of reportText.matchAll(fileUrlRe)) {
    const rawSegment = m[1] ?? '';
    let decoded = rawSegment;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      decoded = rawSegment;
    }
    const rawPath = decoded.trim();
    if (!rawPath || rawPath.includes('*') || rawPath.includes('<')) continue;
    add({
      rawPath,
      ...(m[2] ? { lineStart: Number.parseInt(m[2], 10) } : {}),
      ...(m[3] ? { lineEnd: Number.parseInt(m[3], 10) } : {}),
      sourceKind: 'file_url',
    });
  }

  // 2. Backtick repo-relative paths with optional :line or #Lline (e.g. `dispatcher/core/foo.ts:42`)
  const prose = stripCodeFences(reportText);
  const inlineRe = /`([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+)(?:(?::(\d+)(?:-(\d+))?)|(?:#L(\d+)(?:-L?(\d+))?))?`/g;
  for (const m of prose.matchAll(inlineRe)) {
    const rawPath = (m[1] ?? '').trim();
    if (!rawPath || rawPath.startsWith('http') || rawPath.includes('..') || !KNOWN_SOURCE_EXT_RE.test(rawPath)) {
      continue;
    }
    const lineStartRaw = m[2] ?? m[4];
    const lineEndRaw = m[3] ?? m[5];
    add({
      rawPath,
      ...(lineStartRaw ? { lineStart: Number.parseInt(lineStartRaw, 10) } : {}),
      ...(lineEndRaw ? { lineEnd: Number.parseInt(lineEndRaw, 10) } : {}),
      sourceKind: 'inline_path',
    });
  }

  return refs.slice(0, 80);
}

export function verifyReportCitationsAndPlaceholders(
  reportText: string,
  workspaceDir?: string | null,
): { findings: VerificationFinding[]; passedChecks: string[] } {
  const findings: VerificationFinding[] = [];
  const passedChecks: string[] = [];
  const text = (reportText ?? '').trim();
  if (!text) return { findings, passedChecks };

  // Check unfinished placeholder markers outside code blocks
  const proseLines = stripCodeFences(text).split(/\r?\n/);
  let placeholderHits = 0;
  for (let i = 0; i < proseLines.length; i += 1) {
    const line = proseLines[i]!;
    if (PLACEHOLDER_LINE_RE.test(line)) {
      placeholderHits += 1;
      if (placeholderHits <= 3) {
        findings.push({
          id: `placeholder_${i + 1}`,
          verifierId: 'report_citation_verifier',
          severity: 'medium',
          location: `report:line_${i + 1}`,
          expected: '交付正文不应包含未完成的 TODO / FIXME / TBD / 占位符标记',
          observed: line.trim().slice(0, 120),
          reproHint: '补全或移除未完成的占位说明后再提交交付。',
        });
      }
    }
  }
  if (placeholderHits === 0) {
    passedChecks.push('report_no_placeholders');
  }

  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { findings, passedChecks };
  }

  const refs = extractWorkspaceCitations(text);
  let verifiedCount = 0;
  const lineCountCache = new Map<string, number>();

  for (const ref of refs) {
    const resolved = resolveFileInsideWorkspace(workspaceDir, ref.rawPath);
    if (!resolved.ok) {
      // Ignore file:// references pointing outside workspace (e.g. brain artifacts or external docs)
      if (resolved.reason === 'outside') continue;
      // Only flag inline repo-relative paths as missing when they have explicit line numbers or look like project dirs
      const looksLikeProjectFile = ref.sourceKind === 'file_url'
        || ref.lineStart !== undefined
        || /^(?:dispatcher|web|tests|scripts|docs|src|packages|lib|app)\//.test(ref.rawPath);
      if (!looksLikeProjectFile) continue;
      findings.push({
        id: `missing_ref_${findings.length + 1}`,
        verifierId: 'report_citation_verifier',
        severity: 'high',
        location: ref.rawPath,
        expected: '报告中引用的工作区文件应真实存在',
        observed: `工作区内未找到文件：${ref.rawPath}`,
        reproHint: '核实实际文件路径，严禁编造或猜测不存在的文件路径。',
      });
      continue;
    }

    if (ref.lineStart !== undefined) {
      let totalLines = lineCountCache.get(resolved.absPath);
      if (totalLines === undefined) {
        try {
          const st = fs.statSync(resolved.absPath);
          if (st.size <= MAX_VERIFY_FILE_BYTES) {
            totalLines = fs.readFileSync(resolved.absPath, 'utf8').split(/\r?\n/).length;
            lineCountCache.set(resolved.absPath, totalLines);
          }
        } catch { /* ignore */ }
      }
      if (totalLines !== undefined) {
        const maxLine = Math.max(ref.lineStart, ref.lineEnd ?? ref.lineStart);
        if (ref.lineStart < 1 || maxLine > totalLines) {
          findings.push({
            id: `oob_line_${findings.length + 1}`,
            verifierId: 'report_citation_verifier',
            severity: 'high',
            location: `${resolved.relPath}:${ref.lineStart}${ref.lineEnd ? `-${ref.lineEnd}` : ''}`,
            expected: `引用行号应在 1..${totalLines} 范围内`,
            observed: `文件 ${resolved.relPath} 实际共 ${totalLines} 行，引用行号越界（${maxLine}）`,
            reproHint: '重新核对源码实际行号并更新报告引用。',
          });
          continue;
        }
      }
    }
    verifiedCount += 1;
  }

  if (verifiedCount > 0) {
    passedChecks.push(`verified_citations:${verifiedCount}`);
  }
  return { findings, passedChecks };
}

export function verifyStructuredFilesAndSecrets(
  workspaceDir?: string | null,
  targetRelPaths: string[] = [],
  reportText = '',
): { findings: VerificationFinding[]; passedChecks: string[] } {
  const findings: VerificationFinding[] = [];
  const passedChecks: string[] = [];

  if (reportText && redactSensitiveText(reportText) !== reportText) {
    findings.push({
      id: 'secret_leak_report',
      verifierId: 'structured_and_secret_verifier',
      severity: 'critical',
      location: 'report_body',
      expected: '交付正文中不得包含明文 API Key、Token、私钥或密码',
      observed: '检测到疑似明文密钥或敏感凭据片段',
      reproHint: '立即移除敏感凭据或使用环境变量/脱敏占位符替代。',
    });
  } else if (reportText) {
    passedChecks.push('report_secret_clean');
  }

  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { findings, passedChecks };
  }

  for (const rel of targetRelPaths) {
    const resolved = resolveFileInsideWorkspace(workspaceDir, rel);
    if (!resolved.ok) continue;
    const ext = path.extname(resolved.relPath).toLowerCase();
    if (!TEXT_VERIFY_EXTS.has(ext)) continue;
    try {
      const st = fs.statSync(resolved.absPath);
      if (st.size > MAX_VERIFY_FILE_BYTES) continue;
      const content = fs.readFileSync(resolved.absPath, 'utf8');
      if (ext === '.json') {
        try {
          JSON.parse(content);
          passedChecks.push(`json_valid:${resolved.relPath}`);
        } catch (err) {
          findings.push({
            id: `invalid_json_${findings.length + 1}`,
            verifierId: 'structured_and_secret_verifier',
            severity: 'high',
            location: resolved.relPath,
            expected: 'JSON 交付文件应为合法可解析的 JSON 语法',
            observed: err instanceof Error ? err.message : String(err),
            reproHint: `修复 ${resolved.relPath} 的 JSON 语法错误并通过 JSON.parse 校验。`,
          });
        }
      }
      if (redactSensitiveText(content) !== content) {
        findings.push({
          id: `secret_leak_file_${findings.length + 1}`,
          verifierId: 'structured_and_secret_verifier',
          severity: 'critical',
          location: resolved.relPath,
          expected: '交付文件中不得硬编码明文密钥、Token 或私钥',
          observed: `文件 ${resolved.relPath} 包含疑似敏感凭据`,
          reproHint: `清理 ${resolved.relPath} 中的硬编码敏感凭据。`,
        });
      } else {
        passedChecks.push(`file_secret_clean:${resolved.relPath}`);
      }
    } catch { /* ignore unreadable files */ }
  }

  return { findings, passedChecks };
}

export function adaptHtmlVerificationToFindings(
  targetRel: string,
  v: HtmlArtifactVerification,
  expectMotion: boolean,
): { findings: VerificationFinding[]; passedChecks: string[] } {
  const findings: VerificationFinding[] = [];
  const passedChecks: string[] = [];
  if (v.skipped) return { findings, passedChecks };

  if (v.pageErrors && v.pageErrors.length > 0) {
    for (let i = 0; i < v.pageErrors.length; i += 1) {
      findings.push({
        id: `html_runtime_err_${i + 1}`,
        verifierId: 'html_browser_verifier',
        severity: 'high',
        location: targetRel,
        expected: '页面在真实浏览器加载与运行期间零 JS 异常 / 未捕获 Promise 拒绝',
        observed: v.pageErrors[i]!,
        reproHint: `在浏览器打开 ${targetRel} 修复该运行时异常。`,
      });
    }
  } else {
    passedChecks.push(`html_zero_runtime_errors:${targetRel}`);
  }

  if (v.blankPage === true) {
    findings.push({
      id: 'html_blank_page',
      verifierId: 'html_browser_verifier',
      severity: 'high',
      location: targetRel,
      expected: '首屏应渲染可见内容（非空白页面）',
      observed: '页面加载后未检测到任何可见文本、有效尺寸 Canvas/SVG 或图像内容',
      reproHint: `检查 ${targetRel} 的渲染初始化逻辑与样式可见性。`,
    });
  } else if (v.blankPage === false) {
    passedChecks.push(`html_non_blank:${targetRel}`);
  }

  if (expectMotion) {
    if (v.hasCanvasOrSvg === false) {
      findings.push({
        id: 'html_missing_visual_surface',
        verifierId: 'html_browser_verifier',
        severity: 'high',
        location: targetRel,
        expected: '动态/可视化 HTML 作品应包含 Canvas 或 SVG 视觉渲染主体',
        observed: '未在 DOM 中检测到有效 Canvas 或 SVG 元素',
        reproHint: '使用 Canvas 或 SVG 渲染核心可视化/动画主体，不得退化为纯文字介绍页。',
      });
    }
    if (v.motionDetected === false) {
      findings.push({
        id: 'html_no_motion',
        verifierId: 'html_browser_verifier',
        severity: 'high',
        location: targetRel,
        expected: '观察窗口内应持续呈现可见的画布变化、DOM 位移或运行中的 CSS/WAAPI 动画',
        observed: v.details || '观察窗口内未检测到画布变化或运行中的动画',
        reproHint: '确保动画循环（如 requestAnimationFrame 或 CSS keyframes）在页面打开后自动运行且产生可见帧变化。',
      });
    } else if (v.motionDetected === true) {
      passedChecks.push(`html_motion_verified:${targetRel}`);
    }
  }

  if (v.horizontalOverflow === true) {
    findings.push({
      id: 'html_horizontal_overflow',
      verifierId: 'html_browser_verifier',
      severity: 'medium',
      location: targetRel,
      expected: '1280×800 桌面视口下不应出现明显水平溢出滚动条',
      observed: 'documentElement.scrollWidth 超出视口宽度',
      reproHint: '检查固定宽度元素或添加响应式布局与 box-sizing: border-box。',
    });
  } else if (v.horizontalOverflow === false) {
    passedChecks.push(`html_no_horizontal_overflow:${targetRel}`);
  }

  return { findings, passedChecks };
}

export function runDeliverableVerification(
  input: DeliverableVerificationInput,
): DeliverableVerificationReport {
  const verifiers: string[] = [];
  const passedChecks: string[] = [];
  const findings: VerificationFinding[] = [];

  if (input.reportText) {
    verifiers.push('report_citation_verifier');
    const r = verifyReportCitationsAndPlaceholders(input.reportText, input.workspaceDir);
    findings.push(...r.findings);
    passedChecks.push(...r.passedChecks);
  }

  if (input.reportText || (input.targetRelPaths && input.targetRelPaths.length > 0)) {
    verifiers.push('structured_and_secret_verifier');
    const s = verifyStructuredFilesAndSecrets(input.workspaceDir, input.targetRelPaths ?? [], input.reportText ?? '');
    findings.push(...s.findings);
    passedChecks.push(...s.passedChecks);
  }

  if (input.htmlVerification && !input.htmlVerification.skipped) {
    verifiers.push('html_browser_verifier');
    const h = adaptHtmlVerificationToFindings(
      input.htmlTargetRel || 'deliverable.html',
      input.htmlVerification,
      input.expectMotion !== false,
    );
    findings.push(...h.findings);
    passedChecks.push(...h.passedChecks);
  }

  if (input.checkProjectContract && input.workspaceDir) {
    try {
      const spec = loadProjectVerificationSpec(input.workspaceDir);
      if (spec) {
        verifiers.push('project_contract_verifier');
        const audit = validateVerificationSpec(spec);
        if (audit.ok) {
          passedChecks.push(`project_contract_valid:${spec.app_name}`);
        } else {
          findings.push({
            id: 'project_contract_invalid',
            verifierId: 'project_contract_verifier',
            severity: 'high',
            location: '.kdk/verification.yaml',
            expected: '项目验证契约 .kdk/verification.yaml 应合法有效',
            observed: audit.errors.join('; '),
            reproHint: '修复 .kdk/verification.yaml 校验错误。',
          });
        }
      }
    } catch (err) {
      verifiers.push('project_contract_verifier');
      findings.push({
        id: 'project_contract_error',
        verifierId: 'project_contract_verifier',
        severity: 'high',
        location: '.kdk/verification.yaml',
        expected: '项目验证契约路径安全且语法合法',
        observed: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const blockingCount = findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
  const ok = blockingCount === 0;
  const summary = ok
    ? `确定性校验通过（${verifiers.length} 项校验器，${passedChecks.length} 项通过${findings.length > 0 ? `，${findings.length} 项低/中级别提示` : ''}）`
    : `确定性校验发现 ${blockingCount} 项阻断缺陷（共 ${findings.length} 项发现）：${findings.filter((f) => f.severity === 'critical' || f.severity === 'high').slice(0, 3).map((f) => `[${f.location}] ${f.observed}`).join('；')}`;

  return {
    ok,
    verifiers,
    passedChecks,
    findings,
    blockingCount,
    summary,
  };
}

export function formatSurgicalReworkPrompt(input: {
  findings: ReadonlyArray<VerificationFinding>;
  passedChecks?: ReadonlyArray<string>;
  targetRelPath?: string | null;
  reworkRound: number;
  escalatedReasoningMode?: string | null;
  reviewerNotes?: string;
}): string {
  const lines: string[] = [
    `## 结构化定点修复指令（第 ${input.reworkRound} 轮返工${input.escalatedReasoningMode ? ` · 推理档位已自动升档至 ${input.escalatedReasoningMode}` : ''}）`,
    '- 请**仅针对下方列出的具体缺陷做最小必要修改**，严禁无关重写或删减已通过的正确逻辑。',
  ];
  if (input.targetRelPath) {
    lines.push(`- 目标修复文件：\`${input.targetRelPath}\`（请在原文件上直接修复并保存，不要另存无关副本）。`);
  }
  if (input.findings.length > 0) {
    lines.push('### 待修复缺陷清单（必须逐项解决）');
    for (const f of input.findings.slice(0, 10)) {
      lines.push(
        `- **[${f.severity.toUpperCase()} · ${f.id}]** 位置：\`${f.location}\`\n`
        + `  - 期望：${f.expected}\n`
        + `  - 实测：${f.observed}`
        + (f.reproHint ? `\n  - 修复提示：${f.reproHint}` : ''),
      );
    }
  }
  if (input.reviewerNotes && input.reviewerNotes.trim()) {
    lines.push(`### 调度验收补充说明\n${input.reviewerNotes.trim().slice(0, 1200)}`);
  }
  if (input.passedChecks && input.passedChecks.length > 0) {
    lines.push(
      '### 回归保护（必须继续保持通过的既有检查项）',
      input.passedChecks.slice(0, 12).map((c) => `- ✓ ${c}`).join('\n'),
    );
  }
  lines.push('完成后请明确列出你针对每条缺陷编号所做的具体修复与自测结果。');
  return lines.join('\n\n');
}
