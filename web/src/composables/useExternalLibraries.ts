import { onMounted, onScopeDispose, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { ApiError, trackSession } from "@/api/client";
import { listLibraries, saveLibrary, type ExternalLibrary } from "@/external/catalog";
import { StorageError } from "@/external/transport";
import { useAuthStore } from "@/stores/auth";

/** Keep decrypted credentials scoped to the open settings or library view. */
export function useExternalLibraries() {
  const auth = useAuthStore();
  const { t } = useI18n();
  const libraries = shallowRef<ExternalLibrary[]>([]);
  const loading = ref(true);
  const loadError = ref(false);
  const unreadable = ref(0);
  let active = true;
  let refreshId = 0;

  function key() {
    if (!auth.masterKey) throw new Error(t("external.locked"));
    return auth.masterKey;
  }

  async function refresh() {
    const current = ++refreshId;
    const sameSession = trackSession();
    loading.value = true;
    try {
      const result = await listLibraries(key());
      if (!active || !sameSession() || current !== refreshId) return;
      libraries.value = result.libraries;
      unreadable.value = result.unreadable;
      loadError.value = false;
    } catch {
      if (active && current === refreshId) {
        loadError.value = true;
        libraries.value = [];
      }
    } finally {
      if (active && current === refreshId) loading.value = false;
    }
  }

  async function latest(id: string) {
    const { libraries } = await listLibraries(key());
    return libraries.find(library => library.id === id);
  }

  async function save(library: ExternalLibrary) {
    const sameSession = trackSession();
    const updated = await saveLibrary(key(), library);
    if (active && sameSession()) {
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
      if (error.status === 401) return t("external.locked");
      if ([403, 424].includes(error.status)) return t("external.denied");
    }
    if (error instanceof DOMException && error.name === "OperationError") return t("external.integrityFailed");
    return t("external.operationFailed");
  }

  onMounted(refresh);
  onScopeDispose(() => { active = false; });
  return { libraries, loading, loadError, unreadable, refresh, latest, save, explain };
}
