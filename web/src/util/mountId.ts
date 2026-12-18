// Local IDs are UUIDs. Keep provider IDs scoped to their catalog, including
// while a row is stale or the connection is unavailable.
export function mountId(library: string, item?: string): string {
  return item ? `mount:${library}:${item}` : `mount:${library}`;
}

export function isMounted(id?: string | null): boolean {
  return !!id?.startsWith("mount:");
}

export function mountRoot(id: string | null): string | null {
  return id && isMounted(id) ? id.split(":", 2).join(":") : null;
}
