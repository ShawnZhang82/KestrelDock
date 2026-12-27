import type { WorkflowNodeDef } from '../../lib/api';

const KIND_COLORS: Record<string, { fill: string; stroke: string; badge: string }> = {
  agent: { fill: 'rgba(37, 99, 235, 0.12)', stroke: '#3b82f6', badge: 'Agent' },
  worker_tool: { fill: 'rgba(16, 185, 129, 0.12)', stroke: '#10b981', badge: 'Tool' },
  team: { fill: 'rgba(139, 92, 246, 0.14)', stroke: '#8b5cf6', badge: 'Team' },
  compete: { fill: 'rgba(168, 85, 247, 0.14)', stroke: '#a855f7', badge: 'Compete' },
  quality_gate: { fill: 'rgba(245, 158, 11, 0.14)', stroke: '#f59e0b', badge: 'Gate' },
  approval: { fill: 'rgba(234, 88, 12, 0.15)', stroke: '#ea580c', badge: 'Approval' },
  artifact: { fill: 'rgba(100, 116, 139, 0.14)', stroke: '#64748b', badge: 'Artifact' },
  subworkflow: { fill: 'rgba(14, 165, 233, 0.14)', stroke: '#0ea5e9', badge: 'SubWF' },
  condition: { fill: 'rgba(236, 72, 153, 0.12)', stroke: '#ec4899', badge: 'If' },
};

const STATUS_STROKE: Record<string, string> = {
  succeeded: '#10b981',
  failed: '#ef4444',
  timed_out: '#ef4444',
  running: '#3b82f6',
  awaiting_approval: '#f59e0b',
};

export function computeDagLayout(nodes: WorkflowNodeDef[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthMemo = new Map<string, number>();
  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const n = byId.get(id);
    let d = 0;
    for (const dep of n?.dependsOn ?? []) {
      if (byId.has(dep)) d = Math.max(d, depthOf(dep, visiting) + 1);
    }
    visiting.delete(id);
    depthMemo.set(id, d);
    return d;
  };

  const cols = new Map<number, WorkflowNodeDef[]>();
  for (const n of nodes) {
    const d = depthOf(n.id);
    const arr = cols.get(d) ?? [];
    arr.push(n);
    cols.set(d, arr);
  }

  const nodeW = 166;
  const nodeH = 54;
  const gapX = 56;
  const gapY = 20;
  const padX = 20;
  const padY = 20;
  const pos = new Map<string, { x: number; y: number }>();
  let maxRows = 1;
  const maxCol = Math.max(0, ...cols.keys());

  for (let c = 0; c <= maxCol; c += 1) {
    const colNodes = cols.get(c) ?? [];
    maxRows = Math.max(maxRows, colNodes.length);
    colNodes.forEach((n, rowIdx) => {
      pos.set(n.id, {
        x: padX + c * (nodeW + gapX),
        y: padY + rowIdx * (nodeH + gapY),
      });
    });
  }

  const width = Math.max(padX * 2 + nodeW, padX * 2 + (maxCol + 1) * nodeW + maxCol * gapX);
  const height = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
  return { pos, width, height, nodeW, nodeH };
}

interface WorkflowDagProps {
  nodes: WorkflowNodeDef[];
  edges?: Array<{ from: string; to: string; condition?: string }>;
  statusById?: Record<string, string>;
  selectedNodeId?: string | null;
  onSelectNode?: (id: string) => void;
  compact?: boolean;
}

export function WorkflowDag({ nodes, edges, statusById, selectedNodeId, onSelectNode, compact }: WorkflowDagProps) {
  const layout = computeDagLayout(nodes);
  const edgeList = Array.isArray(edges) && edges.length > 0
    ? edges.map((e) => ({ from: e.from, to: e.to, condition: e.condition }))
    : nodes.flatMap((n) => (n.dependsOn ?? []).map((d) => ({ from: d, to: n.id, condition: undefined })));

  return (
    <div class="dag-canvas-box" style={{ overflowX: 'auto' }}>
      <svg class="dag-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} style={{ maxInlineSize: compact ? '100%' : undefined }}>
        {edgeList.map((e, idx) => {
          const p1 = layout.pos.get(e.from);
          const p2 = layout.pos.get(e.to);
          if (!p1 || !p2) return null;
          const x1 = p1.x + layout.nodeW;
          const y1 = p1.y + layout.nodeH / 2;
          const x2 = p2.x;
          const y2 = p2.y + layout.nodeH / 2;
          const cx = (x1 + x2) / 2;
          const cond = Boolean(e.condition);
          return (
            <path
              key={`${e.from}->${e.to}-${idx}`}
              d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
              fill="none"
              stroke={cond ? '#d97706' : 'var(--border-strong)'}
              stroke-width={cond ? '1.8' : '1.6'}
              stroke-dasharray={cond ? '5 4' : undefined}
            />
          );
        })}

        {nodes.map((n) => {
          const p = layout.pos.get(n.id);
          if (!p) return null;
          const style = KIND_COLORS[n.kind] ?? KIND_COLORS['agent']!;
          const st = statusById?.[n.id];
          const stroke = (st && STATUS_STROKE[st]) || style.stroke;
          const isSelected = selectedNodeId === n.id;
          const detail = n.agentId || n.roleId || n.toolName || n.teamConfig?.teamId || n.subworkflowId || n.approverPolicy || n.kind;
          return (
            <g
              key={n.id}
              transform={`translate(${p.x}, ${p.y})`}
              onClick={() => onSelectNode?.(n.id)}
              style={{ cursor: onSelectNode ? 'pointer' : 'default' }}
            >
              <rect
                class="dag-node-rect"
                width={layout.nodeW}
                height={layout.nodeH}
                rx="10"
                fill={style.fill}
                stroke={stroke}
                stroke-width={isSelected ? '3' : '1.5'}
              />
              <text x="12" y="22" font-size="12" font-weight="650" fill="var(--text-primary)">
                {n.id.length > 20 ? `${n.id.slice(0, 19)}…` : n.id}
              </text>
              <text x="12" y="40" font-size="10.5" fill="var(--text-muted)">
                {(st ? `${st} · ` : `${style.badge} · `) + String(detail).slice(0, 16)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
