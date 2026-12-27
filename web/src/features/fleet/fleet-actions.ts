import type { NodeSummary } from '../../lib/api';

interface ProbeNodeApi {
  getStatus: () => Promise<unknown>;
  testNode: (nodeId: string) => Promise<unknown>;
}

export async function probeNode(
  node: NodeSummary,
  api: ProbeNodeApi,
  onRefresh: () => void,
): Promise<'local_status' | 'remote_test'> {
  if (node.local) {
    await api.getStatus();
    onRefresh();
    return 'local_status';
  }
  await api.testNode(node.id);
  onRefresh();
  return 'remote_test';
}
