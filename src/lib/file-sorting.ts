export type SortDirection = "asc" | "desc";

export type IntegratedSortField =
  | "name"
  | "size"
  | "modified"
  | "permissions"
  | "owner";

export type FilePanelSortColumn = "name" | "size" | "modified";

export interface IntegratedSortableFile {
  name: string;
  type: "file" | "directory";
  size: number;
  modified: Date | string | number;
  permissions: string;
  owner: string;
}

export interface FilePanelSortableEntry {
  name: string;
  size: number;
  modified: string | null;
  file_type: string;
}

/**
 * Shared module-level collators so sorting never constructs an Intl.Collator
 * inside an O(N log N) comparator.
 */
const fileNameCollator = new Intl.Collator(undefined, {
  sensitivity: "base",
});

const defaultCollator = new Intl.Collator();

/**
 * Filters items by case-insensitive substring match on `name`, hoisting
 * `searchTerm.toLowerCase()` outside the filter loop.
 */
export function filterFilesByName<T extends { name: string }>(
  items: readonly T[],
  searchTerm: string,
): T[] {
  if (!searchTerm) {
    return items.slice();
  }
  const query = searchTerm.toLowerCase();
  return items.filter((item) => item.name.toLowerCase().includes(query));
}

function toTimestamp(value: Date | string | number): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/**
 * Sorts IntegratedFileBrowser items:
 * - Always keeps ".." pinned at the top
 * - Always keeps directories before files
 * - Uses shared Intl.Collator instances and pre-parses modified timestamps once per sort run
 */
export function sortIntegratedFiles<T extends IntegratedSortableFile>(
  items: readonly T[],
  sortField: IntegratedSortField,
  sortDirection: SortDirection,
): T[] {
  const dir = sortDirection === "asc" ? 1 : -1;

  if (sortField === "modified") {
    const decorated = items.map((item) => ({
      item,
      modifiedTime: toTimestamp(item.modified),
    }));

    decorated.sort((a, b) => {
      if (a.item.name === ".." && b.item.name === "..") return 0;
      if (a.item.name === "..") return -1;
      if (b.item.name === "..") return 1;

      if (a.item.type !== b.item.type) {
        return a.item.type === "directory" ? -1 : 1;
      }

      // A remote server may omit or malform a date. NaN is not a consistent
      // comparison key: keep unknown dates last, stable among themselves.
      const aUnknown = Number.isNaN(a.modifiedTime);
      const bUnknown = Number.isNaN(b.modifiedTime);
      if (aUnknown || bUnknown) return Number(aUnknown) - Number(bUnknown);
      return (a.modifiedTime - b.modifiedTime) * dir;
    });

    return decorated.map((entry) => entry.item);
  }

  const sorted = items.slice();
  sorted.sort((a, b) => {
    if (a.name === ".." && b.name === "..") return 0;
    if (a.name === "..") return -1;
    if (b.name === "..") return 1;

    if (a.type !== b.type) {
      return a.type === "directory" ? -1 : 1;
    }

    let comparison = 0;
    switch (sortField) {
      case "name":
        comparison = fileNameCollator.compare(a.name, b.name);
        break;
      case "size":
        comparison = a.size - b.size;
        break;
      case "permissions":
        comparison = defaultCollator.compare(a.permissions, b.permissions);
        break;
      case "owner":
        comparison = defaultCollator.compare(a.owner, b.owner);
        break;
    }

    return comparison * dir;
  });

  return sorted;
}

/**
 * Filters and sorts FilePanel entries:
 * - Hoists `filter.toLowerCase()` outside the filter loop
 * - Always keeps directories before files/symlinks
 * - Uses shared `fileNameCollator` for name sorting
 */
export function filterAndSortFileEntries<T extends FilePanelSortableEntry>(
  entries: readonly T[],
  filter: string,
  sortColumn: FilePanelSortColumn,
  sortDirection: SortDirection,
): T[] {
  const result = filterFilesByName(entries, filter);
  const dir = sortDirection === "asc" ? 1 : -1;

  result.sort((a, b) => {
    const aDir = a.file_type === "Directory" ? 0 : 1;
    const bDir = b.file_type === "Directory" ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;

    switch (sortColumn) {
      case "size":
        return (a.size - b.size) * dir;
      case "modified": {
        const aMod = a.modified ?? "";
        const bMod = b.modified ?? "";
        return (aMod < bMod ? -1 : aMod > bMod ? 1 : 0) * dir;
      }
      case "name":
      default:
        return fileNameCollator.compare(a.name, b.name) * dir;
    }
  });

  return result;
}
