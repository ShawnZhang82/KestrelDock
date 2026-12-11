import fsp from 'node:fs/promises';
import path from 'node:path';
import { PolicyViolationError } from '../core/policy.js';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import type { StateStore } from '../core/state-store.js';
import type {
  ChatMessageContentPart,
  TaskMetrics,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

/**
 * Model-agnostic, Pi-independent WorkerAdapter that communicates directly with
 * any InferenceBackend via OpenAI-compatible chat completions.
 * Supports:
 * - Pure Base text/document research (Researcher + pre_pipeline local_rag_retrieve)
 * - Local multimodal vision inspection (UI Inspector -> local_only VLM via base64 image_url)
 */
export class GenericAgentAdapter implements WorkerAdapter {
  public readonly name = 'generic_agent' as const;
  public readonly kind = 'model' as const;
  private readonly stateStore: StateStore;

  constructor(stateStore: StateStore) {
    this.stateStore = stateStore;
  }

  private async loadValidatedImages(
    workdir: string,
    paths?: string[],
  ): Promise<{ parts: ChatMessageContentPart[]; loadedPaths: string[] }> {
    if (!paths || paths.length === 0) {
      return { parts: [], loadedPaths: [] };
    }

    const base = path.resolve(workdir);
    const parts: ChatMessageContentPart[] = [];
    const loadedPaths: string[] = [];

    for (const rel of paths) {
      const ext = path.extname(rel).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      if (!mime) continue;

      const resolved = path.resolve(base, rel);
      if (resolved !== base && !resolved.startsWith(base + path.sep)) {
        throw new PolicyViolationError(
          'invalid_image_path',
          `Image path escapes workspace boundary: ${rel}`,
        );
      }

      const stat = await fsp.stat(resolved);
      if (!stat.isFile()) {
        throw new PolicyViolationError(
          'invalid_image_path',
          `Image path is not a file: ${rel}`,
        );
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new PolicyViolationError(
          'image_too_large',
          `Image '${rel}' exceeds ${MAX_IMAGE_BYTES} byte limit (${stat.size} bytes)`,
        );
      }

      const b64 = (await fsp.readFile(resolved)).toString('base64');
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${b64}` },
      });
      loadedPaths.push(rel);
    }

    return { parts, loadedPaths };
  }

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    if (!ctx.backend || !ctx.capability) {
      throw new Error(
        `GenericAgentAdapter requires a resolved InferenceBackend and CapabilityBinding for role '${ctx.role.name}'`,
      );
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });

    const isVisionRole = ctx.role.capability === 'vision_inspect';
    const images = await this.loadValidatedImages(
      ctx.workspace.workdir,
      ctx.request.inputs?.paths,
    );

    if (isVisionRole && images.loadedPaths.length === 0) {
      throw new PolicyViolationError(
        'missing_image_input',
        `Vision role '${ctx.role.name}' requires at least one image path (.png/.jpg/.webp/.gif) in inputs.paths`,
      );
    }

    ctx.onEvent({
      type: 'generic_agent_start',
      model: ctx.capability.model_id,
      visionImages: images.loadedPaths.length,
    });

    const userContent: string | ChatMessageContentPart[] =
      images.parts.length > 0
        ? [
            {
              type: 'text',
              text: `${frozen.userPrompt}\n\nAttached local images: ${images.loadedPaths.join(', ')}`,
            },
            ...images.parts,
          ]
        : frozen.userPrompt;

    const resp = await ctx.backend.chatCompletion(
      {
        model: ctx.capability.model_id,
        messages: [
          { role: 'system', content: frozen.systemPrompt },
          { role: 'user', content: userContent },
        ],
        reasoningMode: ctx.capability.reasoning_mode,
        thinkingBudget: ctx.capability.thinking_budget,
        maxTokens: ctx.capability.max_output_tokens,
        temperature: 0.1,
      },
      ctx.signal,
    );

    const logLine = `[generic_agent] model=${resp.model} prompt=${resp.usage.promptTokens} cached=${resp.usage.cachedTokens} completion=${resp.usage.completionTokens}\n`;
    await fsp.appendFile(path.join(ctx.runDir, 'worker.log'), logLine, 'utf8');

    const reportArtifact = await this.stateStore.writeArtifact(
      ctx.runId,
      'report.md',
      resp.content || '(empty assistant response)',
      'text/markdown; charset=utf-8',
    );

    const cacheHitRatio =
      resp.usage.promptTokens > 0
        ? Number((resp.usage.cachedTokens / resp.usage.promptTokens).toFixed(4))
        : 0;

    const metrics: TaskMetrics = {
      runtimeMs: Date.now() - start,
      turns: 1,
      toolCalls: images.loadedPaths.length,
      modelCalls: 1,
      promptTokens: resp.usage.promptTokens,
      completionTokens: resp.usage.completionTokens,
      cachedTokens: resp.usage.cachedTokens,
      reasoningTokens: resp.usage.reasoningTokens,
      cacheHitRatio,
      ttftMs: resp.usage.ttftMs,
      tokPerSec: resp.usage.tokPerSec,
    };

    ctx.onEvent({
      type: 'generic_agent_end',
      model: resp.model,
      cacheHitRatio,
      completionTokens: resp.usage.completionTokens,
    });

    return {
      rawText: resp.content,
      artifacts: [reportArtifact],
      metrics,
      sandboxed: true,
      sandboxType: 'in_process_no_shell_local_only',
    };
  }
}
