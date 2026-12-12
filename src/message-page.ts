// Both chat endpoints use an exclusive message ID cursor, in chronological order.
export function messagePage<T extends { id: string }>(all: T[], params: URLSearchParams) {
  const limit = Number.parseInt(params.get("limit") || "", 10);
  const totalCount = all.length;
  if (!Number.isFinite(limit) || limit <= 0) return { messages: all, hasMore: false, totalCount };
  const before = params.get("before")?.trim();
  const end = before ? Math.max(0, all.findIndex(m => m.id === before)) : totalCount;
  const start = Math.max(0, end - Math.min(limit, 400));
  return { messages: all.slice(start, end), hasMore: start > 0, totalCount };
}
