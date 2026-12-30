function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateToolWorkerToolArgs(tool: string, toolArgs: unknown): string | null {
  const ta = toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs)
    ? (toolArgs as Record<string, unknown>)
    : {};
  switch (tool) {
    case 'fs_write':
      if (!isNonEmptyString(ta['path'])) return 'fs_write requires tool_args.path';
      if (typeof ta['content'] !== 'string') return 'fs_write requires string tool_args.content';
      return null;
    case 'fs_edit':
      if (!isNonEmptyString(ta['path']) || typeof ta['target'] !== 'string' || !ta['target']) {
        return 'fs_edit requires tool_args.path and non-empty tool_args.target';
      }
      return null;
    case 'fs_mkdir':
      return isNonEmptyString(ta['path']) ? null : 'fs_mkdir requires tool_args.path';
    case 'fs_read':
      return isNonEmptyString(ta['path']) ? null : 'fs_read requires tool_args.path';
    case 'shell_exec':
      return isNonEmptyString(ta['command']) ? null : 'shell_exec requires non-empty tool_args.command';
    case 'rg_search':
      return isNonEmptyString(ta['pattern']) ? null : 'rg_search requires inputs.tool_args.pattern';
    default:
      return null;
  }
}
