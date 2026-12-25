export const MODEL_CARD_PAGE_SIZE = 12

export function filterModelEntries<T>(entries: T[], query: string, searchText: (entry: T) => string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return entries
  return entries.filter(entry => searchText(entry).toLowerCase().includes(q))
}

export function sortReadyFirst<T>(entries: T[], isReady: (entry: T) => boolean): T[] {
  return [...entries].sort((a, b) => Number(isReady(b)) - Number(isReady(a)))
}

export function paginateEntries<T>(entries: T[], page: number, size = MODEL_CARD_PAGE_SIZE) {
  const safeSize = Math.max(1, Math.floor(size))
  const totalPages = Math.max(1, Math.ceil(entries.length / safeSize))
  const current = Math.min(Math.max(1, Math.floor(page) || 1), totalPages)
  return {
    page: current,
    totalPages,
    items: entries.slice((current - 1) * safeSize, current * safeSize),
  }
}
