export const DEFAULT_PAGE_SIZE = 10;

export function paginateItems<T>(
  items: T[],
  page: number,
  pageSize: number,
  defaultPageSize = DEFAULT_PAGE_SIZE,
): { rows: T[]; page: number; pageSize: number; total: number; totalPages: number } {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : defaultPageSize;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Number.isFinite(page) ? Math.min(totalPages, Math.max(1, Math.round(page))) : 1;
  return {
    rows: items.slice((safePage - 1) * size, (safePage - 1) * size + size),
    page: safePage,
    pageSize: size,
    total,
    totalPages,
  };
}
