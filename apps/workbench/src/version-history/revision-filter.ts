export const REVISION_SEARCH_THRESHOLD = 8;

// Match only the number and the localized, sanitized title already shown in the row.
export function filterRevisions<T extends { revision: number; displayTitle: string }>(
  rows: readonly T[],
  query: string,
): readonly T[] {
  const term = query.trim().toLowerCase();
  if (!term) return rows;
  const number = /^v?(\d+)$/.exec(term);
  if (number) return rows.filter(row => String(row.revision) === number[1]);
  return rows.filter(row => row.displayTitle.toLowerCase().includes(term));
}
