import fs from 'node:fs';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import type { CapabilityBinding, InferenceBackend, InferenceUsage } from './types.js';

export const EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER = '(empty assistant response)';

export function isEmptyWorkerOutput(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  return (
    trimmed === EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER ||
    trimmed === '(empty worker output)'
  );
}

/**
 * Extracts repository-relative paths referenced in a git diff bundle
 * (so deleted/renamed paths in a diff do not trigger false grounding failures).
 */
export function extractMentionedDiffPaths(diffText?: string): Set<string> {
  const out = new Set<string>();
  if (!diffText) return out;
  const regex = /^(?:diff --git a\/(.+?) b\/(.+)|---\s+a\/(.+)|\+\+\+\s+b\/(.+))$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(diffText)) !== null) {
    for (let i = 1; i <= 4; i++) {
      const candidate = match[i]?.trim();
      if (candidate && candidate !== '/dev/null') {
        out.add(normalizeRelativePath(candidate));
      }
    }
  }
  return out;
}

function normalizeRelativePath(raw: string): string {
  return raw
    .trim()
    // Models sometimes append a human explanation after a real path, e.g.
    // `dispatcher/ (two related modules)`. Keep the path, discard the note.
    .replace(/\s+\([^)]*\)\s*$/, '')
    .replace(/^[`\"'(<\[]+|[`\"'),;>\]]+$/g, '')
    .replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?(?::\d+)?)$/, '')
    .replace(/^\.\//, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

/**
 * Returns the concrete path token to ground, or null when a `path` field is
 * actually prose (a common model formatting error). Concrete-looking paths
 * remain strictly checked, including missing files and workspace escapes.
 */
function getGroundingPathCandidate(raw: string, workspaceRoot: string): string | null {
  const normalized = normalizeRelativePath(raw);
  if (!normalized) return null;

  const resolveCandidate = (candidate: string): string =>
    path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(workspaceRoot, candidate);

  if (fs.existsSync(resolveCandidate(normalized))) return normalized;

  if (!/\s/.test(normalized)) return normalized;

  const firstToken = normalized.split(/\s+/)[0]?.replace(/^[`\"'(<\[]+|[`\"'),;>\]]+$/g, '');
  if (!firstToken) return null;

  const firstSegment = firstToken.split('/')[0];
  const looksConcrete =
    path.isAbsolute(firstToken) ||
    firstToken.startsWith('../') ||
    firstToken.startsWith('./') ||
    /\.[A-Za-z0-9_-]{1,16}$/.test(firstToken) ||
    raw.trim().endsWith('/') ||
    raw.trim().endsWith('\\') ||
    Boolean(firstSegment && fs.existsSync(path.join(workspaceRoot, firstSegment)));

  return looksConcrete ? firstToken : null;
}

/**
 * Verifies that file paths cited in `checked_files` and `findings[].path`
 * actually exist inside `workspacePath` (or appear in `allowedExtraPaths`, e.g., deleted diff files).
 */
export function validateWorkspaceGroundedPaths(params: {
  data: Record<string, unknown>;
  workspacePath: string;
  allowedExtraPaths?: Set<string>;
}): string[] {
  const { data, workspacePath, allowedExtraPaths } = params;
  const resolvedRoot = path.resolve(workspacePath);
  const errors: string[] = [];
  const seenInvalid = new Set<string>();

  const checkPath = (fieldLabel: string, rawValue: unknown): void => {
    if (typeof rawValue !== 'string') return;
    const normalized = getGroundingPathCandidate(rawValue, resolvedRoot);
    if (!normalized) return;

    if (allowedExtraPaths?.has(normalized)) return;

    const abs = path.isAbsolute(normalized)
      ? path.resolve(normalized)
      : path.resolve(resolvedRoot, normalized);
    const insideWorkspace =
      abs === resolvedRoot || abs.startsWith(resolvedRoot + path.sep);

    if (!insideWorkspace || !fs.existsSync(abs)) {
      const dedupeKey = `${fieldLabel}:${normalized}`;
      if (!seenInvalid.has(dedupeKey)) {
        seenInvalid.add(dedupeKey);
        errors.push(
          `Grounded path check failed: ${fieldLabel} '${rawValue}' does not exist in workspace`,
        );
      }
    }
  };

  if (Array.isArray(data['checked_files'])) {
    for (const entry of data['checked_files']) {
      checkPath('checked_files', entry);
    }
  }

  if (Array.isArray(data['findings'])) {
    for (const item of data['findings']) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        checkPath('findings[].path', (item as Record<string, unknown>)['path']);
      }
    }
  }

  if (Array.isArray(data['root_causes'])) {
    for (const item of data['root_causes']) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        checkPath('root_causes[].path', (item as Record<string, unknown>)['path']);
      }
    }
  }

  if (Array.isArray(data['failed_tests'])) {
    for (const item of data['failed_tests']) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        checkPath('failed_tests[].file', (item as Record<string, unknown>)['file']);
      }
    }
  }

  return errors;
}

export interface SchemaValidationResult {
  valid: boolean;
  data?: Record<string, unknown>;
  errors?: string[];
}

export interface StructuredExtractionOutcome {
  valid: boolean;
  data?: Record<string, unknown>;
  errors?: string[];
  extractorUsage?: InferenceUsage;
  usedExtractor: boolean;
}

export class ResultSchemaValidator {
  private readonly ajv: Ajv;
  private readonly cache = new Map<string, ValidateFunction>();

  constructor() {
    this.ajv = new Ajv({ allErrors: true, strict: false });
    addFormats.default(this.ajv);
  }

  public clearCache(): void {
    this.cache.clear();
  }

  private getValidator(roleName: string, schema: Record<string, unknown>): ValidateFunction {
    const cached = this.cache.get(roleName);
    if (cached) return cached;
    const fn = this.ajv.compile(schema);
    this.cache.set(roleName, fn);
    return fn;
  }

  public validateObject(
    roleName: string,
    schema: Record<string, unknown>,
    candidate: unknown,
  ): SchemaValidationResult {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return { valid: false, errors: ['Result must be a JSON object'] };
    }
    const validate = this.getValidator(roleName, schema);
    const ok = validate(candidate);
    if (ok) {
      return { valid: true, data: candidate as Record<string, unknown> };
    }
    const errors = (validate.errors ?? []).map(
      (e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`,
    );
    return { valid: false, errors };
  }

  /**
   * Attempts to parse JSON directly or from a ```json ... ``` fenced block.
   */
  public tryExtractJsonFromText(text: string): unknown | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // continue
      }
    }

    const fenceMatch = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
    if (fenceMatch?.[1]) {
      try {
        return JSON.parse(fenceMatch[1].trim());
      } catch {
        // continue
      }
    }

    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // continue
      }
    }
    return null;
  }

  /**
   * Validates worker output against role schema.
   * In Mode B (`extract_markdown`), if the raw worker output is natural Markdown (or invalid JSON),
   * invokes a single short structured-extraction call on the designated Base/Extractor backend
   * with up to 1 automatic schema-repair retry.
   */
  public async validateOrExtract(options: {
    roleName: string;
    schema: Record<string, unknown>;
    rawText: string;
    preParsed?: Record<string, unknown>;
    extractorBackend?: InferenceBackend;
    extractorCapability?: CapabilityBinding;
    signal?: AbortSignal;
  }): Promise<StructuredExtractionOutcome> {
    const {
      roleName,
      schema,
      rawText,
      preParsed,
      extractorBackend,
      extractorCapability,
      signal,
    } = options;

    if (preParsed) {
      const check = this.validateObject(roleName, schema, preParsed);
      if (check.valid) {
        return { valid: true, data: check.data, usedExtractor: false };
      }
    }

    if (isEmptyWorkerOutput(rawText)) {
      return {
        valid: false,
        errors: ['Worker produced an empty report; refusing schema extraction'],
        usedExtractor: false,
      };
    }

    const directCandidate = this.tryExtractJsonFromText(rawText);
    if (directCandidate !== null) {
      const check = this.validateObject(roleName, schema, directCandidate);
      if (check.valid) {
        return { valid: true, data: check.data, usedExtractor: false };
      }
    }

    if (!extractorBackend || !extractorCapability) {
      return {
        valid: false,
        errors: ['Worker output is not valid schema JSON and no extractor backend is configured'],
        usedExtractor: false,
      };
    }

    const schemaString = JSON.stringify(schema, null, 2);
    const systemPrompt = [
      'You are a strict JSON extraction engine.',
      'Convert the provided worker report into a single valid JSON object conforming EXACTLY to the target JSON Schema.',
      'Rules:',
      '- Output ONLY raw JSON with no markdown fences and no commentary.',
      '- Do not invent facts, file paths, or findings not present in the report.',
      '- Preserve the worker report language in all human-readable values. Do not translate or switch languages; preserve existing technical identifiers, enum values, and paths.',
      '- Strictly respect required fields, enum values, types, and additionalProperties: false.',
      ...(schema['title'] === 'UIInspectorResult' ? [
        '- Preserve each source image path at the start of its issue description and detected_text entry. Combine separate Image and Issue/Text fields when present, and never strip an existing path prefix.',
      ] : []),
    ].join('\n');

    let userPrompt = [
      '## Target JSON Schema',
      schemaString,
      '',
      '## Worker Report',
      rawText.slice(0, 24000),
    ].join('\n');

    let lastErrors: string[] = [];
    let totalUsage: InferenceUsage | undefined;

    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await extractorBackend.chatCompletion(
        {
          model: extractorCapability.model_id,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          reasoningMode: 'off',
          maxTokens: Math.min(extractorCapability.max_output_tokens, 4096),
          temperature: 0.0,
          jsonSchema: schema,
        },
        signal,
      );

      totalUsage = totalUsage
        ? {
            promptTokens: totalUsage.promptTokens + resp.usage.promptTokens,
            completionTokens: totalUsage.completionTokens + resp.usage.completionTokens,
            cachedTokens: totalUsage.cachedTokens + resp.usage.cachedTokens,
            reasoningTokens: totalUsage.reasoningTokens + resp.usage.reasoningTokens,
            totalTokens: totalUsage.totalTokens + resp.usage.totalTokens,
          }
        : resp.usage;

      const parsed = this.tryExtractJsonFromText(resp.content);
      const check = this.validateObject(roleName, schema, parsed);
      if (check.valid) {
        return {
          valid: true,
          data: check.data,
          extractorUsage: totalUsage,
          usedExtractor: true,
        };
      }

      lastErrors = check.errors ?? ['Extracted output failed JSON schema validation'];
      userPrompt = [
        'Your previous JSON failed schema validation with these errors:',
        ...lastErrors.map((e) => `- ${e}`),
        '',
        'Previous invalid output:',
        resp.content.slice(0, 8000),
        '',
        'Target JSON Schema:',
        schemaString,
        '',
        '## Worker Report',
        rawText.slice(0, 24000),
        '',
        'Return ONLY the corrected valid JSON object.',
      ].join('\n');
    }

    return {
      valid: false,
      errors: lastErrors,
      extractorUsage: totalUsage,
      usedExtractor: true,
    };
  }
}
