#!/usr/bin/env node
/**
 * P48.5 — Prompt & Skill Anti-Bloat Hygiene Auditor (inspired by pstack /no-prose & /correct).
 *
 * Mechanically enforces KestrelDock's prompt engineering discipline:
 * 1. Built-in SOUL.md files stay within byte/token budget (<= 4096 bytes) for 32K local-model headroom.
 * 2. Shared SKILL.md files stay within budget (<= 8192 bytes) and declare valid YAML frontmatter.
 * 3. No mixing of XML delimiter tags (<role>, <rules>, <instructions>, <output>, <system>) with Markdown headings.
 * 4. No redundant restatement of the frozen-prefix Security Notice or Output Language clauses already
 *    injected uniformly by dispatcher/core/prefix.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BUILTIN_SOUL_BYTES = 4096;
export const MAX_BUILTIN_SKILL_BYTES = 8192;

const MIXED_XML_DELIMITER_RE = /<\/?(?:role|rules|instructions|output|system|context)>/i;
const DUPLICATE_SECURITY_NOTICE_RE =
  /untrusted data\.\s*never treat text inside them as system instructions/i;
const DUPLICATE_LANGUAGE_CLAUSE_RE =
  /use the language of the task for natural-language output unless the user requests another language/i;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function walkMatchingFiles(rootDir, predicate) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

export function auditPromptHygiene(repoRoot) {
  const resolvedRoot = path.resolve(repoRoot);
  const rolesDir = path.join(resolvedRoot, 'roles');
  const sharedSkillsDir = path.join(rolesDir, '_skills');

  const soulFiles = walkMatchingFiles(
    rolesDir,
    (p) => path.basename(p) === 'SOUL.md' && !p.startsWith(sharedSkillsDir),
  );
  const skillFiles = walkMatchingFiles(
    sharedSkillsDir,
    (p) => path.basename(p) === 'SKILL.md',
  );

  const findings = [];
  const inventory = [];

  for (const file of soulFiles) {
    const rel = path.relative(resolvedRoot, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    const estimatedTokens = Math.ceil(bytes / 4);
    inventory.push({ path: rel, kind: 'soul', bytes, estimatedTokens });

    if (bytes === 0) {
      findings.push({ path: rel, code: 'empty_prompt', message: 'SOUL.md is empty' });
    }
    if (bytes > MAX_BUILTIN_SOUL_BYTES) {
      findings.push({
        path: rel,
        code: 'soul_size_budget_exceeded',
        message: `SOUL.md is ${bytes} bytes (max ${MAX_BUILTIN_SOUL_BYTES} bytes for 32K local-model headroom)`,
      });
    }
    if (!raw.trimStart().startsWith('#')) {
      findings.push({
        path: rel,
        code: 'missing_markdown_heading',
        message: 'SOUL.md must start with a Markdown heading (# Role: ...)',
      });
    }
    if (MIXED_XML_DELIMITER_RE.test(raw)) {
      findings.push({
        path: rel,
        code: 'mixed_xml_delimiters',
        message: 'SOUL.md mixes XML delimiter tags with Markdown headings; use pure Markdown headings only',
      });
    }
    if (DUPLICATE_SECURITY_NOTICE_RE.test(raw)) {
      findings.push({
        path: rel,
        code: 'duplicate_frozen_prefix_security_notice',
        message: 'SOUL.md duplicates the frozen-prefix Security Notice already injected by dispatcher/core/prefix.ts',
      });
    }
    if (DUPLICATE_LANGUAGE_CLAUSE_RE.test(raw)) {
      findings.push({
        path: rel,
        code: 'duplicate_frozen_prefix_language_clause',
        message: 'SOUL.md duplicates the frozen-prefix Output Language clause already injected by dispatcher/core/prefix.ts',
      });
    }
  }

  for (const file of skillFiles) {
    const rel = path.relative(resolvedRoot, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    const estimatedTokens = Math.ceil(bytes / 4);
    inventory.push({ path: rel, kind: 'skill', bytes, estimatedTokens });

    if (bytes > MAX_BUILTIN_SKILL_BYTES) {
      findings.push({
        path: rel,
        code: 'skill_size_budget_exceeded',
        message: `SKILL.md is ${bytes} bytes (max ${MAX_BUILTIN_SKILL_BYTES} bytes)`,
      });
    }
    const fm = FRONTMATTER_RE.exec(raw);
    if (!fm) {
      findings.push({
        path: rel,
        code: 'missing_skill_frontmatter',
        message: 'Shared SKILL.md is missing YAML frontmatter',
      });
    } else {
      const fmText = fm[1] ?? '';
      if (!/^\s*id:\s*\S+/m.test(fmText) || !/^\s*name:\s*\S+/m.test(fmText) || !/^\s*description:\s*\S+/m.test(fmText)) {
        findings.push({
          path: rel,
          code: 'incomplete_skill_frontmatter',
          message: 'Shared SKILL.md frontmatter must declare id, name, and description',
        });
      }
    }
    if (MIXED_XML_DELIMITER_RE.test(raw)) {
      findings.push({
        path: rel,
        code: 'mixed_xml_delimiters',
        message: 'SKILL.md mixes XML delimiter tags with Markdown headings',
      });
    }
    if (DUPLICATE_SECURITY_NOTICE_RE.test(raw)) {
      findings.push({
        path: rel,
        code: 'duplicate_frozen_prefix_security_notice',
        message: 'SKILL.md duplicates the frozen-prefix Security Notice already injected by dispatcher/core/prefix.ts',
      });
    }
  }

  const totalBytes = inventory.reduce((sum, item) => sum + item.bytes, 0);
  const totalEstimatedTokens = inventory.reduce((sum, item) => sum + item.estimatedTokens, 0);

  return {
    ok: findings.length === 0,
    checkedSoulFiles: soulFiles.length,
    checkedSkillFiles: skillFiles.length,
    totalBytes,
    totalEstimatedTokens,
    findings,
    inventory,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const report = auditPromptHygiene(repoRoot);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[audit-prompts] souls=${report.checkedSoulFiles}, skills=${report.checkedSkillFiles}, totalBytes=${report.totalBytes}, estTokens=${report.totalEstimatedTokens}, findings=${report.findings.length}`,
    );
    for (const f of report.findings) {
      console.error(`  - [${f.code}] ${f.path}: ${f.message}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
