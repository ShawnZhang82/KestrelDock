interface PaginationBarProps {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  pageSizeOptions?: number[];
}

export function PaginationBar({
  total,
  page,
  pageSize,
  totalPages,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = [10, 20, 50, 100],
}: PaginationBarProps) {
  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, page * pageSize);
  return (
    <div data-pagination-bar style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '10px 12px', borderTop: '1px solid var(--border-subtle)', fontSize: '12px', background: 'var(--bg-surface)' }}>
      <div style={{ color: 'var(--text-muted)' }}>
        共 {total} 条 · 当前显示第 {startIdx}–{endIdx} 条 · 第 {page} / {totalPages} 页
      </div>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', gap: '4px', alignItems: 'center', fontSize: '12px' }}>
          <span>每页</span>
          <select
            class="field-select"
            style={{ width: 'auto', padding: '2px 6px', fontSize: '12px' }}
            data-page-size
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number((e.currentTarget as HTMLSelectElement).value))}
          >
            {pageSizeOptions.map((s) => <option key={s} value={s}>{s} 条</option>)}
          </select>
        </label>
        <button type="button" class="pill-btn" data-page-first disabled={page <= 1} onClick={() => onPageChange(1)}>首页</button>
        <button type="button" class="pill-btn" data-page-prev disabled={page <= 1} onClick={() => onPageChange(page - 1)}>上一页</button>
        <button type="button" class="pill-btn" data-page-next disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>下一页</button>
        <button type="button" class="pill-btn" data-page-last disabled={page >= totalPages} onClick={() => onPageChange(totalPages)}>末页</button>
      </div>
    </div>
  );
}
