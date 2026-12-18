import { onMounted, onScopeDispose, ref, shallowRef } from "vue";
import { i18n } from "@/locales";
import { ApiError, trackSession } from "@/api/client";
import type { MoveDestination } from "@/api/types";
import { listLibraries, saveLibrary, type ExternalLibrary } from "@/external/catalog";
import { StorageError } from "@/external/transport";
import { useAuthStore } from "@/stores/auth";

// Other tabs need only an invalidation signal. They fetch their own view of
// the account instead of passing decrypted settings or keys between windows.
export function useLibraryUpdates(refresh: () => void) {
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("df-library-updates");
  if (channel) channel.onmessage = refresh;
  onScopeDispose(() => channel?.close());
  return () => channel?.postMessage("refresh");
}

export function useExternalLibraries() {
  const session = createLibrarySession({ includeDisconnected: true });
  const notify = useLibraryUpdates(session.refresh);
  onMounted(session.refresh);
  onScopeDispose(session.clear);
  return { ...session, notify };
}

/** Each view owns its decrypted catalogs. A late response must never restore
 * credentials after the view closes or the account changes. */
export function createLibrarySession({ includeDisconnected = false } = {}) {
  const auth = useAuthStore();
  const { t } = i18n.global;
  const libraries = shallowRef<ExternalLibrary[]>([]);
  const loading = ref(true);
  const loadError = ref(false);
  const unreadable = ref(0);
  let generation = 0;
  let refreshId = 0;

  function clear() {
    generation++;
    refreshId++;
    libraries.value = [];
    unreadable.value = 0;
    loadError.value = false;
    loading.value = false;
  }

  function key() {
    if (!auth.masterKey) throw new Error(t("external.locked"));
    return auth.masterKey;
  }

  async function refresh() {
    const current = ++refreshId;
    const sameSession = trackSession();
    loading.value = true;
    try {
      const result = await listLibraries(key(), includeDisconnected);
      if (!sameSession() || current !== refreshId) return;
      libraries.value = result.libraries.map(row => {
        const known = libraries.value.find(item => item.id === row.id);
        return known && known.revision > row.revision ? known : row;
      });
      unreadable.value = result.unreadable;
      loadError.value = false;
    } catch {
      if (sameSession() && current === refreshId) {
        loadError.value = true;
        libraries.value = [];
      }
    } finally {
      if (current === refreshId) loading.value = false;
    }
  }

  async function latest(id: string) {
    const { libraries } = await listLibraries(key());
    return libraries.find(library => library.id === id);
  }

  async function save(library: ExternalLibrary, destination?: MoveDestination) {
    const start = generation;
    const sameSession = trackSession();
    const updated = await saveLibrary(key(), library, destination);
    // A later refresh may already have dropped this mount.
    const known = libraries.value.find(row => row.id === updated.id);
    if (generation === start && sameSession() &&
        (known ? known.revision <= updated.revision : library.revision === 0)) {
      libraries.value = [...libraries.value.filter(row => row.id !== updated.id), updated];
    }
    return updated;
  }

  function explain(error: unknown) {
    if (error instanceof StorageError) {
      const message = t("external.storageFailure", {
        action: t("external.stage." + error.method),
        reason: t("external.storage." + error.code),
      });
      return error.cleanupName ? message + " " + t("external.cleanup", { name: error.cleanupName }) : message;
    }
    if (error instanceof ApiError) {
      if (error.status === 409) return t("external.conflict");
      if (error.status === 413) return t("external.catalogFull");
      if (error.status === 404) return t("external.missing");
      if (error.status === 405) return t("external.upgradeServer");
      if (error.status === 401) return t("external.locked");
      if ([403, 424].includes(error.status)) return t("external.denied");
    }
    if (error instanceof DOMException && error.name === "OperationError") return t("external.integrityFailed");
    return t("external.operationFailed");
  }

  return { libraries, loading, loadError, unreadable, refresh, latest, save, explain, clear };
}
