import { defineStore } from "pinia";
import { ref, computed, watch } from "vue";

import { foldersApi } from "@/api/folders";
import { trackSession } from "@/api/client";
import { cryptoApi, ensureCryptoReady } from "@/workers/crypto";
import { useAuthStore } from "./auth";
import { useFilesStore } from "./files";
import { useMountsStore } from "./mounts";
import { isMounted } from "@/util/mountId";
import { fromBase64, toBase64 } from "@/crypto/file";
import type {
  CreateFolderRequest,
  DeleteFolderRequest,
  FolderInfo,
  PatchFolderRequest,
} from "@/api/types";
import { visibleEntries, type Entry, type SortDirection, type SortKey } from "@/util/fileOrder";

import { mediaKind } from "@/util/media";
import { encrypt, decrypt } from "@/crypto/symmetric";

export type FolderMode = "auto" | "normal" | "photos";
export class FolderModeUnsupportedError extends Error {}

export interface FolderNode {
  mode?: FolderMode;
  id: string;
  parentId: string | null;
  folderKey: Uint8Array;
  name: string;
  createdAt: string;
}

export const PAGE_SIZE = 50;

export const useFoldersStore = defineStore("folders", () => {
  const mounts = useMountsStore();
  const folders = ref<FolderNode[]>([]);
  const currentFolderId = ref<string | null>(null);
  const page = ref(0);
  const search = ref("");
  type SortOrder = { key: SortKey; direction: SortDirection };
  const sortChoices = ref<Partial<Record<"normal" | "photos", SortOrder>>>({});
  const loading = ref(false);
  const error = ref<string | null>(null);
  const auth = useAuthStore();
  let loadId = 0;
  watch(() => auth.masterKey, () => {
    ++loadId;
    folders.value = [];
    navigateTo(null);
    error.value = null;
    loading.value = false;
  }, { flush: "sync" });

  function masterKey(): Uint8Array {
    const key = auth.masterKey;
    if (!key) throw new Error("not unlocked — master key missing");
    return key;
  }

  const byId = computed(() => {
    const m = new Map<string, FolderNode>();
    for (const f of folders.value) m.set(f.id, f);
    return m;
  });

  // Keep local key wrapping and recursive local deletion strictly inside
  // the local tree. Only navigation and listing use the combined tree.
  const navigation = computed(() => {
    const nodes = new Map<string, Pick<FolderNode, "id" | "name" | "parentId" | "mode"> & {
      provider?: string; createdAt?: string;
    }>(byId.value);
    for (const node of mounts.folders) {
      const parentId = node.parentId;
      nodes.set(node.id, parentId && !isMounted(parentId) && !byId.value.has(parentId)
        ? { ...node, parentId: null } : node);
    }
    return nodes;
  });

  function folderKeyOf(id: string): Uint8Array | undefined {
    return byId.value.get(id)?.folderKey;
  }

  const currentMode = computed<FolderMode>(() => currentFolderId.value === null
    ? "normal" : navigation.value.get(currentFolderId.value)?.mode ?? "auto");

  const effectiveMode = computed<"normal" | "photos">(() => {
    if (currentMode.value !== "auto") return currentMode.value;
    const store = useFilesStore();
    const ready = store.filesWithParent(currentFolderId.value).filter((file) => file.status === "ready");
    const pictures = ready.filter((file) => mediaKind(store.displayMimes[file.id], store.displayNames[file.id]) === "image");
    return pictures.length * 2 > ready.length ? "photos" : "normal";
  });

  const order = computed<SortOrder>(() => sortChoices.value[effectiveMode.value] ?? {
    key: effectiveMode.value === "photos" ? "capturedAt" : "createdAt", direction: "desc",
  });
  const sortKey = computed<SortKey>({
    get: () => order.value.key,
    set(key) {
      const direction = key === "capturedAt" || key === "createdAt" ? "desc" : "asc";
      sortChoices.value[effectiveMode.value] = { key, direction };
    },
  });
  const sortDir = computed<SortDirection>({
    get: () => order.value.direction,
    set(direction) { sortChoices.value[effectiveMode.value] = { key: order.value.key, direction }; },
  });

  async function setFolderMode(id: string, mode: FolderMode): Promise<void> {
    if (isMounted(id)) {
      await mounts.setMode(id, mode);
      return;
    }
    const node = byId.value.get(id);
    if (!node) throw new Error("Folder not found");
    const enc = mode === "auto" ? null : await encrypt(node.folderKey, new TextEncoder().encode(mode));
    const response = await foldersApi.patch(id, {
      encrypted_type: enc ? toBase64(enc.ciphertext) : null,
      encrypted_type_nonce: enc ? toBase64(enc.iv) : null,
    });
    if (!response.folder_type_updated) throw new FolderModeUnsupportedError("Update the DragonFox Drive server to save folder types.");
    folders.value = folders.value.map((folder) => folder.id === id ? { ...folder, mode } : folder);
  }

  const breadcrumbs = computed(() => {
    const path = [];
    const visited = new Set<string>();
    let cur = currentFolderId.value ? navigation.value.get(currentFolderId.value) : undefined;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      path.push(cur);
      cur = cur.parentId ? navigation.value.get(cur.parentId) : undefined;
    }
    return path.reverse();
  });

  const combinedChildren = computed<Entry[]>(() => {
    const files = useFilesStore();
    const entries: Entry[] = [...navigation.value.values()]
      .filter(folder => folder.parentId === currentFolderId.value)
      .map(folder => ({ kind: "folder", folder }));
    for (const file of files.filesWithParent(currentFolderId.value)) entries.push({ kind: "file", file });
    return visibleEntries(entries, files, search.value, sortKey.value, sortDir.value);
  });

  const totalPages = computed(() =>
    Math.max(1, Math.ceil(combinedChildren.value.length / PAGE_SIZE)),
  );

  const paginatedView = computed<Entry[]>(() => {
    const start = page.value * PAGE_SIZE;
    return combinedChildren.value.slice(start, start + PAGE_SIZE);
  });

  watch([search, sortKey, sortDir], () => { page.value = 0; });
  watch(totalPages, count => { if (page.value >= count) page.value = count - 1; });

  async function loadTree(): Promise<string | undefined> {
    const requestId = ++loadId;
    loading.value = true;
    error.value = null;
    try {
      await ensureCryptoReady();
      if (requestId !== loadId) return;
      const mk = masterKey();
      const { folders: rows, snapshot } = await foldersApi.list();

      // 1. decrypt parent ids with master_key
      const shape: { row: FolderInfo; parentId: string | null }[] = [];
      for (const row of rows) {
        const parentId =
          row.encrypted_parent_id && row.encrypted_parent_id_nonce
            ? await cryptoApi.decryptParentId(
                mk,
                fromBase64(row.encrypted_parent_id),
                fromBase64(row.encrypted_parent_id_nonce),
              )
            : null;
        shape.push({ row, parentId });
      }

      // 2. orphan recovery: parent not present → root
      const idSet = new Set(rows.map((r) => r.id));
      for (const s of shape) {
        if (s.parentId && !idSet.has(s.parentId)) s.parentId = null;
      }

      // 3. BFS the key-wrap chain from roots
      const childrenOf = new Map<string | null, string[]>();
      for (const s of shape) {
        const arr = childrenOf.get(s.parentId) ?? [];
        arr.push(s.row.id);
        childrenOf.set(s.parentId, arr);
      }
      const keyById = new Map<string, Uint8Array>();
      const modeById = new Map<string, FolderMode>();
      const nameById = new Map<string, string>();
      const queue: (string | null)[] = [null];
      const processed = new Set<string>();
      while (queue.length) {
        const parent = queue.shift()!;
        for (const cid of childrenOf.get(parent) ?? []) {
          if (processed.has(cid)) continue;
          processed.add(cid);
          const s = shape.find((x) => x.row.id === cid)!;
          const wrapperKey = parent === null ? mk : keyById.get(parent)!;
          const folderKey = await cryptoApi.unwrapFolderKey(
            {
              ciphertext: fromBase64(s.row.encrypted_folder_key),
              iv: fromBase64(s.row.encrypted_folder_key_nonce),
            },
            wrapperKey,
          );
          keyById.set(cid, folderKey);
          const name = await cryptoApi.decryptFolderName(
            folderKey,
            fromBase64(s.row.encrypted_name),
            fromBase64(s.row.encrypted_name_nonce),
          );
          nameById.set(cid, name);
          if (s.row.encrypted_type && s.row.encrypted_type_nonce) {
            // Older rows omit these fields. Failure of this optional metadata
            // must not make the names or children of the folder inaccessible.
            try {
              const bytes = await decrypt(folderKey, fromBase64(s.row.encrypted_type), fromBase64(s.row.encrypted_type_nonce));
              const value = new TextDecoder().decode(bytes);
              if (value === "normal" || value === "photos") modeById.set(cid, value);
            } catch { /* fall back to automatic classification */ }
          }
          queue.push(cid);
        }
      }

      if (requestId !== loadId) return;
      folders.value = shape.map((s) => ({
        id: s.row.id,
        parentId: s.parentId,
        mode: modeById.get(s.row.id) ?? "auto",
        folderKey: keyById.get(s.row.id)!,
        name: nameById.get(s.row.id) ?? "(encrypted)",
        createdAt: s.row.created_at,
      }));
      return snapshot;
    } catch (e) {
      if (requestId === loadId) error.value = (e as Error).message;
    } finally {
      if (requestId === loadId) loading.value = false;
    }
  }

  function navigateTo(folderId: string | null): void {
    currentFolderId.value = folderId;
    search.value = "";
    page.value = 0;
  }

  function setPage(n: number): void {
    page.value = Math.min(Math.max(0, n), totalPages.value - 1);
  }

  async function createFolder(name: string): Promise<void> {
    error.value = null;
    const parentId = currentFolderId.value;
    if (parentId && isMounted(parentId)) {
      await mounts.editFolder(parentId, { name }, true);
      return;
    }
    await createLocalFolder(name, parentId);
  }

  async function createLocalFolder(name: string, parentId: string | null,
    move?: { signal: AbortSignal; snapshot: string; mode?: "photos" | "normal" }) {
    const signal = move?.signal;
    const sameSession = trackSession();
    function check() {
      signal?.throwIfAborted();
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
    }
    try {
      await ensureCryptoReady();
      check();
      const mk = masterKey();
      const folderKey = await cryptoApi.newFolderKey();
      let wrapperKey: Uint8Array;
      if (parentId === null) {
        wrapperKey = mk;
      } else {
        const pk = folderKeyOf(parentId);
        if (!pk) throw new Error("current folder key not available");
        wrapperKey = pk;
      }
      const wrapped = await cryptoApi.wrapFolderKey(folderKey, wrapperKey);
      const nameEnc = await cryptoApi.encryptFolderName(folderKey, name);
      const parentEnc = await cryptoApi.encryptParentId(mk, parentId);
      const type = move?.mode ? await encrypt(folderKey, new TextEncoder().encode(move.mode)) : null;
      const body: CreateFolderRequest = {
        ...(move && { expected_folder_snapshot: move.snapshot }),
        ...(type && { encrypted_type: toBase64(type.ciphertext), encrypted_type_nonce: toBase64(type.iv) }),
        encrypted_parent_id: parentEnc ? toBase64(parentEnc.ciphertext) : null,
        encrypted_parent_id_nonce: parentEnc ? toBase64(parentEnc.iv) : null,
        encrypted_folder_key: toBase64(wrapped.ciphertext),
        encrypted_folder_key_nonce: toBase64(wrapped.iv),
        encrypted_name: toBase64(nameEnc.ciphertext),
        encrypted_name_nonce: toBase64(nameEnc.iv),
      };
      check();
      const { id, snapshot } = await foldersApi.create(body);
      check();
      folders.value = [
        ...folders.value,
        { id, parentId, folderKey, name, mode: move?.mode, createdAt: new Date().toISOString() },
      ];
      return { id, snapshot };
    } catch (e) {
      if (sameSession() && !signal?.aborted) error.value = (e as Error).message;
      throw e;
    }
  }

  async function renameFolder(id: string, newName: string): Promise<void> {
    if (isMounted(id)) {
      await mounts.editFolder(id, { name: newName });
      return;
    }
    const node = byId.value.get(id);
    if (!node) throw new Error("folder not found");
    const enc = await cryptoApi.encryptFolderName(node.folderKey, newName);
    await foldersApi.patch(id, {
      encrypted_name: toBase64(enc.ciphertext),
      encrypted_name_nonce: toBase64(enc.iv),
    });
    folders.value = folders.value.map((f) => (f.id === id ? { ...f, name: newName } : f));
  }

  function isDescendant(candidateId: string, ancestorId: string): boolean {
    let cur = byId.value.get(candidateId) ?? null;
    while (cur) {
      if (cur.id === ancestorId) return true;
      cur = cur.parentId ? byId.value.get(cur.parentId) ?? null : null;
    }
    return false;
  }

  async function moveFolder(id: string, newParentId: string | null): Promise<void> {
    if (isMounted(id)) {
      await mounts.move(id, newParentId, "folder");
      return;
    }
    if (newParentId !== null && isDescendant(newParentId, id)) {
      throw new Error("cannot move a folder into itself or its own descendant");
    }
    const mk = masterKey();
    const node = byId.value.get(id);
    if (!node) throw new Error("folder not found");
    let wrapperKey: Uint8Array;
    if (newParentId === null) {
      wrapperKey = mk;
    } else {
      const pk = folderKeyOf(newParentId);
      if (!pk) throw new Error("target folder key not available");
      wrapperKey = pk;
    }
    const wrapped = await cryptoApi.wrapFolderKey(node.folderKey, wrapperKey);
    const parentEnc = await cryptoApi.encryptParentId(mk, newParentId);
    const body: PatchFolderRequest = {
      encrypted_parent_id: parentEnc ? toBase64(parentEnc.ciphertext) : null,
      encrypted_parent_id_nonce: parentEnc ? toBase64(parentEnc.iv) : null,
      encrypted_folder_key: toBase64(wrapped.ciphertext),
      encrypted_folder_key_nonce: toBase64(wrapped.iv),
    };
    await foldersApi.patch(id, body);
    folders.value = folders.value.map((f) =>
      f.id === id ? { ...f, parentId: newParentId } : f,
    );
  }

  async function deleteFolder(id: string): Promise<void> {
    if (isMounted(id)) {
      await mounts.remove(id, "folder");
      return;
    }
    const filesStore = useFilesStore();
    await filesStore.refresh();
    const folderIds = new Set<string>([id]);
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const f of folders.value) {
        if (f.parentId === cur && !folderIds.has(f.id)) {
          folderIds.add(f.id);
          stack.push(f.id);
        }
      }
    }
    const fileIds = new Set<string>();
    for (const fid of folderIds) {
      for (const file of filesStore.filesWithParent(fid)) {
        fileIds.add(file.id);
      }
    }
    const body: DeleteFolderRequest = {
      folder_ids: [...folderIds],
      file_ids: [...fileIds],
    };
    await foldersApi.remove(id, body);
    folders.value = folders.value.filter((f) => !folderIds.has(f.id));
    await filesStore.refresh();
    if (currentFolderId.value && folderIds.has(currentFolderId.value)) {
      navigateTo(null);
    }
  }

  return {
    folders,
    navigation,
    currentFolderId,
    currentMode,
    effectiveMode,
    search,
    sortKey,
    sortDir,
    setFolderMode,
    page,
    loading,
    error,
    breadcrumbs,
    totalPages,
    combinedChildren,
    paginatedView,
    loadTree,
    navigateTo,
    setPage,
    createFolder,
    createLocalFolder,
    renameFolder,
    moveFolder,
    deleteFolder,
    folderKeyOf,
  };
});
