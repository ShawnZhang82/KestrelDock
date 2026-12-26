const TEMPLATE_TOKEN_RE = /\{\{\s*([a-zA-Z_$][a-zA-Z0-9_.-]{0,127})\s*\}\}/g;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export interface WorkflowTemplateContext {
  inputs: Record<string, unknown>;
  nodes?: Record<string, Record<string, unknown>>;
}

export interface WorkflowTemplateRenderResult {
  rendered: string;
  interpolatedVariables: string[];
  missingVariables: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lookupPath(root: Record<string, unknown>, segments: string[]): { found: boolean; value: unknown } {
  let cursor: unknown = root;
  for (const seg of segments) {
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) {
      return { found: false, value: undefined };
    }
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[seg];
  }
  return { found: true, value: cursor };
}

function resolveTemplateVariable(
  token: string,
  context: WorkflowTemplateContext,
): { found: boolean; value: unknown } {
  if (token.startsWith('$input.')) {
    return lookupPath(context.inputs, token.slice('$input.'.length).split('.'));
  }
  if (token.startsWith('inputs.')) {
    return lookupPath(context.inputs, token.slice('inputs.'.length).split('.'));
  }
  if (token.startsWith('$node.') || token.startsWith('nodes.')) {
    const rest = token.startsWith('$node.') ? token.slice('$node.'.length) : token.slice('nodes.'.length);
    const parts = rest.split('.');
    const nodeId = parts[0] ?? '';
    const fieldPath = parts.slice(1);
    if (!nodeId || FORBIDDEN_SEGMENTS.has(nodeId) || fieldPath.length === 0) {
      return { found: false, value: undefined };
    }
    const nodesMap = context.nodes ?? {};
    if (!Object.prototype.hasOwnProperty.call(nodesMap, nodeId)) {
      return { found: false, value: undefined };
    }
    return lookupPath(nodesMap[nodeId]!, fieldPath);
  }
  // Shorthand `{{topic}}` resolves directly against workflow inputs
  return lookupPath(context.inputs, token.split('.'));
}

function formatTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/**
 * Extracts unique `{{variable}}` references from a workflow prompt template.
 */
export function extractTemplateVariables(template: string): string[] {
  const seen = new Set<string>();
  TEMPLATE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_TOKEN_RE.exec(template)) !== null) {
    const name = match[1]?.trim();
    if (name) seen.add(name);
  }
  return Array.from(seen);
}

/**
 * Safely interpolates `{{inputs.x}}`, `{{$input.x}}`, `{{x}}`, `{{nodes.<id>.<field>}}`,
 * and `{{$node.<id>.<field>}}` inside workflow prompts while blocking prototype traversal.
 * Unresolved tokens are left verbatim and reported in `missingVariables`.
 */
export function renderWorkflowPromptTemplate(
  template: string,
  context: WorkflowTemplateContext,
): WorkflowTemplateRenderResult {
  const interpolated = new Set<string>();
  const missing = new Set<string>();
  const rendered = template.replace(TEMPLATE_TOKEN_RE, (raw, rawName: string) => {
    const name = rawName.trim();
    const resolved = resolveTemplateVariable(name, context);
    if (!resolved.found || resolved.value === undefined) {
      missing.add(name);
      return raw;
    }
    interpolated.add(name);
    return formatTemplateValue(resolved.value);
  });
  return {
    rendered,
    interpolatedVariables: Array.from(interpolated),
    missingVariables: Array.from(missing),
  };
}
