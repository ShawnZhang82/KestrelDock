import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { DEFAULT_PAGE_SIZE, paginateItems } from '../lib/pagination';

interface PaginationBarProps {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  pageSizeOptions?: number[];
  style?: JSX.IntrinsicElements['div']['style'];
}

export function PaginationBar({
  total,
  page,
  pageSize,
  totalPages,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = [10, 20, 50, 100],
  style,
}: PaginationBarProps) {
  const isZh = typeof document !== 'undefined' ? (document.documentElement.lang || 'zh').toLowerCase().startsWith('zh') : true;
  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, page * pageSize);
  return (
    <div data-pagination-bar style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '10px 12px', borderTop: '1px solid var(--border-subtle)', fontSize: '12px', background: 'var(--bg-surface)', ...(style as Record<string, string | number> | undefined) }}>
      <div style={{ color: 'var(--text-muted)' }}>
        {total === 0
          ? (isZh ? '共 0 条' : '0 items')
          : (isZh ? `共 ${total} 条${totalPages > 1 ? ` · 第 ${startIdx}–${endIdx} 条 · 第 ${page}/${totalPages} 页` : ''}` : `${totalPages > 1 ? `Showing ${startIdx}–${endIdx} of ` : ''}${total} items`)}
      </div>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', gap: '4px', alignItems: 'center', fontSize: '12px' }}>
          <span>{isZh ? '每页' : 'Per page'}</span>
          <select
            class="field-select field-select-sm"
            data-page-size
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number((e.currentTarget as HTMLSelectElement).value))}
          >
            {pageSizeOptions.map((s) => <option key={s} value={s}>{isZh ? `${s} 条` : String(s)}</option>)}
          </select>
        </label>
        {totalPages > 1 && (
          <>
            <button type="button" class="pill-btn" data-page-first disabled={page <= 1} onClick={() => onPageChange(1)}>{isZh ? '首页' : 'First'}</button>
            <button type="button" class="pill-btn" data-page-prev disabled={page <= 1} onClick={() => onPageChange(page - 1)}>{isZh ? '上一页' : 'Prev'}</button>
            <button type="button" class="pill-btn" data-page-next disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>{isZh ? '下一页' : 'Next'}</button>
            <button type="button" class="pill-btn" data-page-last disabled={page >= totalPages} onClick={() => onPageChange(totalPages)}>{isZh ? '末页' : 'Last'}</button>
          </>
        )}
      </div>
    </div>
  );
}

export function usePagination<T>(items: T[], initialPageSize = DEFAULT_PAGE_SIZE, resetDeps: readonly unknown[] = []) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialPageSize);
  const paged = paginateItems(items, page, pageSize, initialPageSize);

  useEffect(() => {
    setPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, resetDeps);

  useEffect(() => {
    if (page > paged.totalPages) setPage(paged.totalPages);
  }, [page, paged.totalPages]);

  return {
    rows: paged.rows,
    page: paged.page,
    pageSize: paged.pageSize,
    total: paged.total,
    totalPages: paged.totalPages,
    setPage,
    setPageSize: (size: number) => {
      setPageSizeState(size);
      setPage(1);
    },
  };
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
}

export function PaginationControls({ p, standalone = false }: { p: PaginationMeta; standalone?: boolean }) {
  return (
    <PaginationBar
      total={p.total}
      page={p.page}
      pageSize={p.pageSize}
      totalPages={p.totalPages}
      onPageChange={p.setPage}
      onPageSizeChange={p.setPageSize}
      style={standalone ? { border: '1px solid var(--border-subtle)', borderRadius: '8px' } : undefined}
    />
  );
}

export function PaginatedItems<T>({
  items,
  renderItem,
  resetKey,
  pageSize = DEFAULT_PAGE_SIZE,
}: {
  items: T[];
  renderItem: (item: T, index: number) => JSX.Element;
  resetKey?: string | number;
  pageSize?: number;
}) {
  const p = usePagination(items, pageSize, resetKey !== undefined ? [resetKey] : []);
  return (
    <>
      {p.rows.map((item, i) => renderItem(item, (p.page - 1) * p.pageSize + i))}
      <PaginationBar
        total={p.total}
        page={p.page}
        pageSize={p.pageSize}
        totalPages={p.totalPages}
        onPageChange={p.setPage}
        onPageSizeChange={p.setPageSize}
        style={{ gridColumn: '1 / -1', border: '1px solid var(--border-subtle)', borderRadius: '8px' }}
      />
    </>
  );
}
