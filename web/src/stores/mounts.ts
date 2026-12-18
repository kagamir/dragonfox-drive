import { defineStore } from "pinia";
import { computed, watch } from "vue";
import { ApiError, trackSession } from "@/api/client";
import type { FileMeta } from "@/api/types";
import { createLibrarySession } from "@/composables/useExternalLibraries";
import { chunkCount, FILE_CHUNK_SIZE, fromBase64, newContentId, type Manifest } from "@/crypto/file";
import { validFolderName, type ExternalFile, type ExternalFolder, type ExternalLibrary } from "@/external/catalog";
import { chunkReader, deleteFileObjects, uploadFile } from "@/external/files";
import { publishUpload } from "@/external/publish";
import { i18n } from "@/locales";
import { isMounted, mountId } from "@/util/mountId";
import { useAuthStore } from "./auth";
import type { FolderMode } from "./folders";

const { t } = i18n.global;
class MountError extends Error {}

export const useMountsStore = defineStore("mounts", () => {
  const auth = useAuthStore();
  const session = createLibrarySession();
  let lifetime = new AbortController();

  function clear() {
    lifetime.abort();
    lifetime = new AbortController();
    session.clear();
  }
  watch(() => auth.masterKey, clear, { flush: "sync" });

  // Expose display metadata only. Credentials and file keys stay inside the
  // in-memory catalog and are never placed in normal drive rows or URLs.
  const folders = computed(() => session.libraries.value.flatMap(({ id, config, folders }) => [
    { id: mountId(id), name: config.name, mode: config.viewMode, parentId: config.mountParentId ?? null,
      provider: config.protocol === "s3" ? "S3" : "WebDAV" },
    ...(folders ?? []).map(folder => ({
      id: mountId(id, folder.id), name: folder.name, mode: folder.viewMode,
      parentId: mountId(id, folder.parentId),
    })),
  ]));
  const listing = computed(() => {
    const files = new Map<string, FileMeta>();
    const children = new Map<string, FileMeta[]>();
    const names: Record<string, string> = {};
    const mimes: Record<string, string> = {};
    for (const library of session.libraries.value) {
      for (const file of library.files) {
        const id = mountId(library.id, file.id);
        const parent = mountId(library.id, file.parentId);
        const row: FileMeta = {
          id, owner_id: auth.userId ?? "", status: file.deleting ? "deleted" : "ready",
          total_size: file.size, chunk_count: chunkCount(file.size), created_at: file.createdAt, updated_at: file.createdAt,
          encrypted_file_key: null, encrypted_file_key_nonce: null, encrypted_manifest: null,
          encrypted_manifest_nonce: null, encrypted_parent_id: null, encrypted_parent_id_nonce: null,
        };
        files.set(id, row);
        const items = children.get(parent) ?? [];
        items.push(row);
        children.set(parent, items);
        names[id] = file.name;
        mimes[id] = file.mime;
      }
    }
    return { files, children, names, mimes };
  });

  function locate(id: string) {
    const [, libraryId, itemId] = id.split(":");
    const library = session.libraries.value.find(lib => lib.id === libraryId);
    if (!library || id !== mountId(library.id, itemId)) throw new MountError(t("external.missing"));
    return { library, itemId };
  }

  function folderAt(id: string) {
    const { library, itemId } = locate(id);
    const folder = library.folders?.find(f => f.id === itemId);
    if (itemId && !folder) throw new MountError(t("external.missing"));
    return { library, folder };
  }

  function fileAt(id: string) {
    const { library, itemId } = locate(id);
    const file = library.files.find(f => f.id === itemId);
    if (!file || file.deleting) throw new MountError(t("external.missing"));
    return { library, file };
  }

  function open(id: string) {
    const { library, file } = fileAt(id);
    const manifest: Manifest = { version: 1, name: file.name, size: file.size, mime: file.mime,
      chunk_size: FILE_CHUNK_SIZE, content_id: file.id, iv_base: file.iv, created_at: file.createdAt };
    return { fileKey: fromBase64(file.key), manifest, fetchChunk: chunkReader(library, file) };
  }

  // Every commit uses the revision seen by the user. Never retry a destructive
  // operation on a newer tree. The caller can review it and try again.
  async function run<T>(action: (check: () => void, signal: AbortSignal) => Promise<T>, abort?: AbortSignal) {
    const sameSession = trackSession();
    const signal = abort ? AbortSignal.any([lifetime.signal, abort]) : lifetime.signal;
    function check() {
      signal.throwIfAborted();
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
    }
    try {
      check();
      const result = await action(check, signal);
      check();
      return result;
    } catch (e) {
      check();
      if (e instanceof MountError) throw e;
      if (e instanceof ApiError && [404, 409].includes(e.status)) await session.refresh();
      throw new MountError(session.explain(e));
    }
  }

  function editFolder(id: string, update: { name?: string; viewMode?: "normal" | "photos"; parentId?: string }, create = false) {
    return run(async () => {
      const { library, folder } = folderAt(id);
      if (update.name !== undefined && !validFolderName(update.name)) throw new MountError(t("external.invalidFolder"));
      if (!create && !folder) {
        const { parentId, ...patch } = update;
        if ("parentId" in update) {
          if (parentId && isMounted(parentId)) throw new MountError(t("toast.moveFailed"));
          return session.save({ ...library, config: { ...library.config, mountParentId: parentId } });
        }
        return session.save({ ...library, config: { ...library.config, ...patch } });
      }
      const folders = library.folders ?? [];
      const next: ExternalFolder = create
        ? { id: newContentId(), name: update.name!, parentId: folder?.id }
        : { ...folder!, ...update };
      if (folders.some(f => f.id !== next.id && f.parentId === next.parentId && f.name === next.name)) {
        throw new MountError(t("external.invalidFolder"));
      }
      return session.save({ ...library, folders: [...folders.filter(f => f.id !== next.id), next] });
    });
  }

  function setMode(id: string, mode: FolderMode) {
    return editFolder(id, { viewMode: mode === "auto" ? undefined : mode });
  }

  function editFile(id: string, patch: { name?: string; parentId?: string }) {
    return run(async () => {
      const { library, file } = fileAt(id);
      return session.save({ ...library, files: library.files.map(f => f === file ? { ...f, ...patch } : f) });
    });
  }

  async function move(id: string, destination: string | null, kind: "file" | "folder") {
    const { library, itemId } = locate(id);
    if (!itemId && kind === "folder") {
      return editFolder(id, { parentId: destination ?? undefined });
    }
    if (!destination) throw new MountError(t("toast.moveFailed"));
    const target = folderAt(destination);
    if (target.library.id !== library.id) throw new MountError(t("toast.moveFailed"));
    const parentId = target.folder?.id;
    return kind === "file" ? editFile(id, { parentId }) : editFolder(id, { parentId });
  }

  // Keep a durable deletion marker until every object has been removed.
  // A failed transfer leaves the entry visible for retry from any device.
  async function finishDeletion(library: ExternalLibrary, files: ExternalFile[], folders: Set<string>,
    check: () => void, signal: AbortSignal) {
    for (const file of files) {
      check();
      await deleteFileObjects(library, file, signal);
    }
    check();
    const ids = new Set(files.map(file => file.id));
    await session.save({ ...library, files: library.files.filter(file => !ids.has(file.id)),
      folders: library.folders?.filter(folder => !folders.has(folder.id)) });
  }

  function remove(id: string, kind: "file" | "folder") {
    return run(async (check, signal) => {
      const { library, itemId } = locate(id);
      if (!itemId) throw new MountError(t("external.manage"));
      const folders = new Set<string>();
      if (kind === "folder") {
        folderAt(id);
        folders.add(itemId);
        const children = new Map<string, string[]>();
        for (const folder of library.folders ?? []) {
          if (!folder.parentId) continue;
          const group = children.get(folder.parentId) ?? [];
          group.push(folder.id);
          children.set(folder.parentId, group);
        }
        for (const parent of folders) children.get(parent)?.forEach(child => folders.add(child));
      }
      const files = library.files.filter(file => kind === "file" ? file.id === itemId :
        file.parentId && folders.has(file.parentId));
      if (kind === "file" && !files.length) throw new MountError(t("external.missing"));
      const ids = new Set(files.map(file => file.id));
      const current = files.some(f => !f.deleting) ? await session.save({
        ...library, files: library.files.map(f => ids.has(f.id) ? { ...f, deleting: true } : f),
      }) : library;
      await finishDeletion(current, files, folders, check, signal);
    });
  }

  function upload(parent: string, source: File, abort: AbortSignal, progress: (ratio: number) => void) {
    return run(async (check, signal) => {
      const { library, folder } = folderAt(parent);
      const sameSession = trackSession();
      const file = await uploadFile(library, source, signal, progress, folder?.id);
      await publishUpload(library, file, { check, sameSession, save: session.save, latest: session.latest });
      return mountId(library.id, file.id);
    }, abort);
  }

  function replaceText(id: string, text: string) {
    return run(async (check, signal) => {
      const { library, file } = fileAt(id);
      const source = new File([text], file.name, { type: file.mime, lastModified: Date.parse(file.createdAt) });
      const sameSession = trackSession();
      const next = await uploadFile(library, source, signal, undefined, file.parentId);
      // Publish the new file and retire the previous one in a single CAS.
      // A conflict must never overwrite another editor's work.
      const current = await publishUpload(library, next, {
        check, sameSession, latest: async () => undefined,
        save: draft => session.save({ ...draft,
          files: draft.files.map(f => f.id === file.id ? { ...f, deleting: true } : f) }),
      });
      try {
        await finishDeletion(current, [file], new Set(), check, signal);
      } catch {
        // The user's edit is already committed. A pending deletion is retryable.
        check();
        await session.refresh();
      }
      return mountId(library.id, next.id);
    });
  }

  return {
    folders, listing, open, editFolder, setMode, editFile, move, remove, upload, replaceText,
    refresh: session.refresh, loadError: session.loadError, unreadable: session.unreadable, clear,
  };
});
