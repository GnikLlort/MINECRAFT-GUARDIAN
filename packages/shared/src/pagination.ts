export interface PaginationParams {
  page: number;
  pageSize: number;
  offset: number;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

export function parsePagination(
  input: { page?: unknown; pageSize?: unknown },
  defaults: { pageSize: number; maxPageSize: number },
): PaginationParams {
  const rawPage = typeof input.page === "string" ? Number.parseInt(input.page, 10) : Number(input.page ?? 1);
  const rawSize =
    typeof input.pageSize === "string" ? Number.parseInt(input.pageSize, 10) : Number(input.pageSize ?? defaults.pageSize);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const pageSize =
    Number.isFinite(rawSize) && rawSize >= 1 ? Math.min(Math.floor(rawSize), defaults.maxPageSize) : defaults.pageSize;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function paginationMeta(total: number, params: PaginationParams): PaginationMeta {
  const totalPages = Math.max(1, Math.ceil(total / params.pageSize));
  return {
    page: params.page,
    pageSize: params.pageSize,
    total,
    totalPages,
    hasPrevious: params.page > 1,
    hasNext: params.page < totalPages,
  };
}
