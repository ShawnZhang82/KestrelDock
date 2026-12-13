import { Ajv, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import type { CapabilityBinding, InferenceBackend, InferenceUsage } from './types.js';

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
      '- Strictly respect required fields, enum values, types, and additionalProperties: false.',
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
          maxTokens: Math.min(extractorCapability.max_output_tokens, 2048),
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
