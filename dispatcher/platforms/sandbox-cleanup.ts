import type { SandboxWrappedCommand } from '../core/types.js';

/**
 * Run a child-process lifecycle and always release provider-owned sandbox resources.
 * If both execution and cleanup fail, preserve both failures for diagnosis.
 */
export async function withSandboxCleanup<T>(
  wrapped: Pick<SandboxWrappedCommand, 'cleanup'>,
  operation: () => Promise<T>,
): Promise<T> {
  let operationFailed = false;
  let operationError: unknown;

  try {
    return await operation();
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    try {
      await wrapped.cleanup?.();
    } catch (cleanupError) {
      if (operationFailed) {
        throw new AggregateError(
          [operationError, cleanupError],
          'Sandbox command failed and sandbox cleanup also failed',
        );
      }
      throw cleanupError;
    }
  }
}
