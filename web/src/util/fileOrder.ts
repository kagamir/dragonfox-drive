import type { FileMeta } from "@/api/types";

export type Entry =
  | { kind: "folder"; folder: { id: string; name: string; createdAt?: string } }
  | { kind: "file"; file: FileMeta };

export type SortKey = "createdAt" | "name" | "size" | "status";
export type SortDirection = "asc" | "desc";

const STATUS_RANK: Record<FileMeta["status"], number> = { ready: 0, uploading: 1, pending: 2, deleted: 3 };
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function entryCreatedAt(entry: Entry, fileDates: Record<string, number>): number {
  if (entry.kind === "file") {
    const source = fileDates[entry.file.id];
    if (source !== undefined && Number.isFinite(source)) return source;
  }
  const value = entry.kind === "file" ? entry.file.created_at : entry.folder.createdAt;
  if (!value) return NaN;
  // SQLite's CURRENT_TIMESTAMP has no zone suffix and is always UTC.
  const sqliteUtc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value);
  return Date.parse(sqliteUtc ? value.replace(" ", "T") + "Z" : value);
}

/** Filter and sort the whole folder before splitting it into pages. */
export function visibleEntries(
  entries: Entry[],
  names: Record<string, string>,
  fileDates: Record<string, number>,
  search: string,
  sortKey: SortKey,
  sortDir: SortDirection,
): Entry[] {
  const query = search.trim().toLowerCase();
  const direction = sortDir === "asc" ? 1 : -1;
  const rows = entries.map(entry => ({
    entry,
    id: entry.kind === "folder" ? entry.folder.id : entry.file.id,
    name: entry.kind === "folder" ? entry.folder.name : names[entry.file.id] ?? entry.file.id,
    date: sortKey === "createdAt" ? entryCreatedAt(entry, fileDates) : NaN,
  })).filter(row => !query || row.name.toLowerCase().includes(query));
  rows.sort((a, b) => {
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === "folder" ? -1 : 1;
    let order = 0;
    if (sortKey === "createdAt") {
      if (Number.isFinite(a.date) !== Number.isFinite(b.date)) return Number.isFinite(a.date) ? -1 : 1;
      order = a.date - b.date;
    } else if (sortKey === "name") {
      order = collator.compare(a.name, b.name);
    } else if (a.entry.kind === "file" && b.entry.kind === "file") {
      order = sortKey === "size" ? a.entry.file.total_size - b.entry.file.total_size :
        STATUS_RANK[a.entry.file.status] - STATUS_RANK[b.entry.file.status];
    }
    return order * direction || collator.compare(a.name, b.name) || a.id.localeCompare(b.id);
  });
  return rows.map(row => row.entry);
}
