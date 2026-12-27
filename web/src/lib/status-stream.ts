import type { StatusSnapshot, TaskSummary } from './api';
import { normalizeStatusSnapshot } from './dashboard-data';

export interface StatusSnapshotStream {
  status?: StatusSnapshot;
  tasks?: TaskSummary[];
}

interface SnapshotEventSource {
  addEventListener: (name: string, listener: (event: { data: string }) => void) => void;
  removeEventListener: (name: string, listener: (event: { data: string }) => void) => void;
}

export function subscribeStatusSnapshots(
  source: SnapshotEventSource,
  onSnapshot: (snapshot: StatusSnapshotStream) => void,
): () => void {
  const listener = (event: { data: string }) => {
    try {
      const snapshot = JSON.parse(event.data) as StatusSnapshotStream;
      if (snapshot.status) snapshot.status = normalizeStatusSnapshot(snapshot.status);
      onSnapshot(snapshot);
    } catch {
      // Keepalive and malformed frames do not alter the last good snapshot.
    }
  };
  source.addEventListener('snapshot', listener);
  return () => source.removeEventListener('snapshot', listener);
}
