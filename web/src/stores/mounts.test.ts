import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "./auth";
import { useFoldersStore } from "./folders";
import { useFilesStore } from "./files";
import { useMountsStore } from "./mounts";
import { moveAcrossLibraries } from "./crossMove";
import { mountId } from "@/util/mountId";
import { menuFor, type MenuHandlers } from "@/components/fileMenu";
import { i18n } from "@/locales";
import { listLibraries, saveLibrary, type ExternalFile, type ExternalLibrary } from "@/external/catalog";
import { deleteFileObjects, uploadFile } from "@/external/files";
import { filesApi } from "@/api/files";
import { foldersApi } from "@/api/folders";
import { ApiError } from "@/api/client";
import { toBase64 } from "@/crypto/file";

vi.mock("@/workers/crypto", () => ({
  ensureCryptoReady: vi.fn(), cryptoApi: { decryptChunk: async () => new TextEncoder().encode("text") },
}));
vi.mock("@/api/files", () => ({ filesApi: { remove: vi.fn(), list: async () => ({ files: [], snapshot: "5" }),
  deleteSelection: vi.fn(), getChunk: vi.fn() } }));
vi.mock("@/api/folders", () => ({ foldersApi: { remove: vi.fn(), create: vi.fn(), patch: vi.fn(), list: vi.fn() } }));
vi.mock("@/external/catalog", async original => ({
  ...await original<typeof import("@/external/catalog")>(), listLibraries: vi.fn(), saveLibrary: vi.fn(),
}));
vi.mock("@/external/files", async original => {
  const { externalContent } = await original<typeof import("@/external/files")>();
  return {
    deleteFileObjects: vi.fn(), uploadFile: vi.fn(),
    externalContent: (library: ExternalLibrary, file: ExternalFile) => ({
      ...externalContent(library, file), fetchChunk: async () => new Uint8Array(20),
    }),
  };
});

const local = crypto.randomUUID();
const folder = { id: "ab".repeat(16), name: "Travel" };
const file: ExternalFile = { id: "cd".repeat(16), name: "a.txt", size: 4, createdAt: "2026-01-01", mime: "text/plain",
  key: toBase64(new Uint8Array(32)), iv: toBase64(new Uint8Array(12)) };
const library: ExternalLibrary = { id: crypto.randomUUID(), revision: 1, files: [file], folders: [folder],
  config: { name: "Archive", mountParentId: local, protocol: "webdav", mode: "relay", endpoint: "https://example.test" } };
const root = mountId(library.id);
const child = mountId(library.id, folder.id);
const entry = mountId(library.id, file.id);
const save = vi.mocked(saveLibrary);
const last = () => save.mock.lastCall![1];

beforeEach(async () => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  const auth = useAuthStore();
  auth.masterKey = new Uint8Array(32);
  auth.userId = "u";
  useFoldersStore().folders = [{ id: local, name: "Work", parentId: null, createdAt: "", folderKey: new Uint8Array(32) }];
  vi.mocked(listLibraries).mockResolvedValue({ libraries: [library], unreadable: 0 });
  save.mockImplementation(async (_, draft) => ({ ...draft, revision: draft.revision + 1 }));
  await useMountsStore().refresh();
});

describe("mounted drive navigation", () => {
  it("drops disconnected mounts, cancels old readers and ignores late writes even across reconnects", async () => {
    const mounts = useMountsStore();
    const other = { ...library, id: crypto.randomUUID() };
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [library, other], unreadable: 0 });
    await mounts.refresh();
    const reader = mounts.open(entry);
    const unaffected = mounts.open(mountId(other.id, file.id));
    let acknowledge!: () => void;
    save.mockImplementationOnce(async (_, draft) => {
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return { ...draft, revision: 2 };
    });
    const pending = mounts.editFile(entry, { name: "delayed" });
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [other], unreadable: 0 });
    await mounts.refresh();
    acknowledge();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(mounts.listing.files.has(entry)).toBe(false);
    expect(mounts.folders.some(f => f.id === root || f.id === child)).toBe(false);
    expect(() => mounts.open(entry)).toThrow();
    await expect(unaffected.fetchChunk(0)).resolves.toHaveLength(20);
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [{ ...library, revision: 4 }], unreadable: 0 });
    await mounts.refresh();
    await expect(reader.fetchChunk(0)).rejects.toMatchObject({ name: "AbortError", message: i18n.global.t("external.missing") });
    await expect(mounts.open(entry).fetchChunk(0)).resolves.toHaveLength(20);
  });

  it("uses the normal list, search, breadcrumbs and gallery, isolating the local key tree", async () => {
    const drive = useFoldersStore(), files = useFilesStore();
    expect(drive.combinedChildren).toHaveLength(1);
    drive.navigateTo(local);
    expect(drive.combinedChildren[0]).toMatchObject({ kind: "folder", folder: { id: root, provider: "WebDAV" } });
    expect(drive.folderKeyOf(root)).toBeUndefined();
    drive.navigateTo(child);
    expect(drive.breadcrumbs.map(x => x.name)).toEqual(["Work", "Archive", "Travel"]);
    await drive.setFolderMode(child, "photos");
    expect(drive.effectiveMode).toBe("photos");
    expect(last().folders?.[0].viewMode).toBe("photos");
    drive.navigateTo(root);
    drive.search = "TXT";
    expect(drive.paginatedView).toHaveLength(1);
    expect(files.displayNames[entry]).toBe("a.txt");
    expect(files.filesWithParent(root)[0]).toMatchObject({ id: entry, owner_id: "u" });
    expect(files.filesWithParent(null)).toEqual([]);
    expect(files.files).toEqual([]);
    expect(foldersApi.patch).not.toHaveBeenCalled();
  });

  it("keeps the mount when a local parent is deleted and never submits provider IDs for local deletion", async () => {
    const drive = useFoldersStore();
    await drive.deleteFolder(local);
    expect(foldersApi.remove).toHaveBeenCalledWith(local, { folder_ids: [local], file_ids: [] });
    expect(drive.combinedChildren[0]).toMatchObject({ folder: { id: root } });
    expect(deleteFileObjects).not.toHaveBeenCalled();
    await expect(drive.deleteFolder(root)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
  });

  it("allows changing mount location and name but never offers root deletion or a broken share action", async () => {
    const drive = useFoldersStore();
    drive.navigateTo(local);
    const actions = (index: number) => menuFor(drive.combinedChildren[index], {} as MenuHandlers).map(item => item.label);
    expect(actions(0)).not.toContain(i18n.global.t("common.delete"));
    await drive.moveFolder(root, null);
    await drive.renameFolder(root, "Moved");
    expect(last().config).toMatchObject({ name: "Moved", mountParentId: undefined });
    drive.navigateTo(root);
    expect(actions(1)).not.toContain(i18n.global.t("share.share"));
    await expect(useFilesStore().moveFile(entry, local)).rejects.toThrow();
    expect(filesApi.remove).not.toHaveBeenCalled();
  });

  it("namespaces duplicate provider IDs, ignores a missing parent and clears catalogs on sign out", async () => {
    const second = { ...library, id: crypto.randomUUID(), config: { ...library.config, mountParentId: crypto.randomUUID() } };
    vi.mocked(listLibraries).mockResolvedValueOnce({ libraries: [library, second], unreadable: 0 });
    const mounts = useMountsStore();
    await mounts.refresh();
    expect(useFoldersStore().combinedChildren).toHaveLength(2);
    expect(mounts.listing.files.size).toBe(2);
    useAuthStore().masterKey = null;
    expect(mounts.folders).toEqual([]);
    expect(mounts.listing.files.size).toBe(0);
  });

  it("creates nested folders, rejects duplicates and moves files and folders through the encrypted catalog", async () => {
    const drive = useFoldersStore();
    drive.navigateTo(child);
    await drive.createFolder("Beijing");
    const nested = last().folders!.at(-1)!;
    expect(nested).toMatchObject({ name: "Beijing", parentId: folder.id });
    await expect(drive.createFolder("Beijing")).rejects.toThrow();
    await drive.moveFolder(mountId(library.id, nested.id), root);
    expect(last().folders!.at(-1)!.parentId).toBeUndefined();
    const files = useFilesStore();
    await files.moveFile(entry, child);
    expect(last().files).toEqual([{ ...file, parentId: folder.id }]);
    await files.renameFile(entry, "b.txt");
    expect(files.filesWithParent(child)[0].id).toBe(entry);
    expect(files.displayNames[entry]).toBe("b.txt");
    expect(foldersApi.create).not.toHaveBeenCalled();
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("uploads to the selected provider folder and previews text using the mounted chunk source", async () => {
    const files = useFilesStore();
    useFoldersStore().navigateTo(child);
    const next = { ...file, id: "ad".repeat(16), name: "b.txt", parentId: folder.id };
    vi.mocked(uploadFile).mockResolvedValueOnce(next);
    expect(await files.upload(new File(["text"], next.name))).toBe(mountId(library.id, next.id));
    expect(vi.mocked(uploadFile).mock.lastCall?.[4]).toBe(folder.id);
    expect(last().files).toEqual([file, next]);
    await files.openPreview(files.filesWithParent(child)[0]);
    expect(files.preview).toMatchObject({ name: next.name, kind: "text" });
    expect(filesApi.getChunk).not.toHaveBeenCalled();
    files.closePreview();
  });

  it("replaces text atomically before reclaiming the old file", async () => {
    const next = { ...file, id: "fe".repeat(16) };
    vi.mocked(uploadFile).mockResolvedValueOnce(next);
    await useFilesStore().saveTextFile(entry, "text");
    expect(save.mock.calls.map(([, row]) => row.files)).toEqual([[{ ...file, deleting: true }, next], [next]]);
    expect(vi.mocked(deleteFileObjects).mock.invocationCallOrder[0]).toBeGreaterThan(save.mock.invocationCallOrder[0]);
  });
});

describe("mounted deletion", () => {
  it("persists intent before deletion and clears it at the new revision", async () => {
    await useFilesStore().remove(entry);
    expect(save.mock.calls.map(([, row]) => [row.revision, row.files])).toEqual([[1, [{ ...file, deleting: true }]], [2, []]]);
    const transfer = vi.mocked(deleteFileObjects).mock.invocationCallOrder[0];
    expect(transfer).toBeGreaterThan(save.mock.invocationCallOrder[0]);
    expect(transfer).toBeLessThan(save.mock.invocationCallOrder[1]);
  });

  it("leaves objects intact if saving intent fails", async () => {
    save.mockRejectedValueOnce(new ApiError("changed", 409));
    await expect(useFilesStore().remove(entry)).rejects.toThrow(i18n.global.t("external.conflict"));
    expect(deleteFileObjects).not.toHaveBeenCalled();
    expect(listLibraries).toHaveBeenCalledTimes(2);
  });

  it("retains the marker after partial failure and allows retry", async () => {
    vi.mocked(deleteFileObjects).mockRejectedValueOnce(new Error("provider unavailable"));
    const files = useFilesStore();
    await expect(files.remove(entry)).rejects.toThrow();
    expect(save).toHaveBeenCalledTimes(1);
    expect(files.filesWithParent(root)[0].status).toBe("deleted");
    await files.remove(entry);
    expect(save).toHaveBeenCalledTimes(2);
    expect(last().files).toEqual([]);
  });

  it("deletes a subtree without touching sibling files", async () => {
    const files = useFilesStore(), drive = useFoldersStore();
    const second = { ...file, id: "01".repeat(16), parentId: folder.id };
    vi.mocked(uploadFile).mockResolvedValueOnce(second);
    await files.upload(new File(["text"], file.name), child);
    await drive.deleteFolder(child);
    expect(last().folders).toEqual([]);
    expect(last().files).toEqual([file]);
    expect(vi.mocked(deleteFileObjects).mock.lastCall?.[1].id).toBe(second.id);
  });
});

describe("cross-library moves", () => {
  const dest = { ...library, id: crypto.randomUUID(), revision: 12, files: [] as ExternalFile[], folders: [],
    config: { ...library.config, name: "Backups", mountParentId: undefined } };
  const target = mountId(dest.id);
  const copied = { ...file, id: "ee".repeat(16) };
  const roots = [{ kind: "folder" as const, id: child }, { kind: "file" as const, id: entry }];
  const move = (signal = new AbortController().signal) => moveAcrossLibraries(roots, root, target, signal, vi.fn());

  beforeEach(async () => {
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [library, dest], unreadable: 0 });
    await useMountsStore().refresh();
    vi.mocked(uploadFile).mockResolvedValue(copied);
  });

  it("publishes files and empty folders together, guarding the source marker against the committed target", async () => {
    await move();
    expect(save.mock.calls.map(([, row, guard]) => [row.id, row.revision, row.files, guard])).toEqual([
      [dest.id, 12, [copied], undefined],
      [library.id, 1, [{ ...file, deleting: true }], { library_id: dest.id, revision: 13 }],
      [library.id, 2, [], undefined],
    ]);
    const created = save.mock.calls[0]![1].folders![0]!;
    expect(created.name).toBe(folder.name);
    expect(created.id).not.toBe(folder.id);
    expect(last().folders).toEqual([]);
    expect(deleteFileObjects).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deleteFileObjects).mock.calls[0]![1]).toEqual(file);
  });

  it("uses the target guard even when moving only empty directories to local storage", async () => {
    const drive = useFoldersStore();
    vi.spyOn(drive, "loadTree").mockResolvedValueOnce("6").mockResolvedValue("7");
    vi.spyOn(drive, "createLocalFolder").mockImplementation(async (name, parentId, context) => {
      expect(context?.snapshot).toBe("6");
      drive.folders.push({ name, id: "fresh", parentId, mode: "auto", createdAt: "", folderKey: new Uint8Array(32) });
      return { id: "fresh", snapshot: "7" };
    });
    await moveAcrossLibraries([roots[0]!], root, local, new AbortController().signal, vi.fn());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![2]).toEqual({ folder_snapshot: "7", file_snapshot: "5" });
    expect(last().folders).toEqual([]);
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("checks the local parent version before inserting a file and preserves the source on conflict", async () => {
    vi.spyOn(useFoldersStore(), "loadTree").mockResolvedValue("9");
    const copy = vi.spyOn(useFilesStore(), "copyToLocal").mockRejectedValue(new ApiError("parent deleted", 409));
    await expect(moveAcrossLibraries([roots[1]!], root, local, new AbortController().signal, vi.fn()))
      .rejects.toThrow(i18n.global.t("drive.moveChanged"));
    expect(copy.mock.calls[0]!.slice(1, 3)).toEqual([local, "9"]);
    expect(save).not.toHaveBeenCalled();
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("keeps the external original if another client publishes a same-name file during the copy", async () => {
    vi.spyOn(useFoldersStore(), "loadTree").mockResolvedValue("8");
    const files = useFilesStore();
    vi.spyOn(files, "refresh").mockResolvedValue("57").mockResolvedValueOnce("55");
    vi.spyOn(files, "copyToLocal").mockImplementation(async () => {
      const meta = useMountsStore().listing.files.get(entry)!;
      for (const id of ["fresh", "concurrent"]) {
        files.files.push({ ...meta, id });
        files.fileParents[id] = local;
        files.displayNames[id] = file.name;
      }
      return { id: "fresh", matches: () => true };
    });
    await expect(moveAcrossLibraries([roots[1]!], root, local, new AbortController().signal, vi.fn()))
      .rejects.toThrow(i18n.global.t("drive.moveChanged"));
    expect(save).not.toHaveBeenCalled();
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("never removes a local tree through ordinary delete and refuses nested mounts", async () => {
    const drive = useFoldersStore();
    vi.spyOn(drive, "loadTree").mockResolvedValue("2");
    const localMove = () => moveAcrossLibraries([{ kind: "folder", id: local }], null, target,
      new AbortController().signal, vi.fn());
    await expect(localMove()).rejects.toThrow(i18n.global.t("drive.localMountOnly"));
    expect(save).not.toHaveBeenCalled();
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [dest], unreadable: 0 });
    vi.mocked(filesApi.deleteSelection).mockRejectedValueOnce(new ApiError("stale", 409));
    await expect(localMove()).rejects.toThrow(i18n.global.t("drive.moveChanged"));
    expect(filesApi.deleteSelection).toHaveBeenCalledWith({
      folder_ids: [local], file_ids: [], expected_folder_snapshot: "2", expected_file_snapshot: "5",
      destination: { library_id: dest.id, revision: 13 },
    });
    expect(foldersApi.remove).not.toHaveBeenCalled();
    expect(filesApi.remove).not.toHaveBeenCalled();
  });

  it("preflights the entire selection for collisions before writing", async () => {
    vi.mocked(listLibraries).mockResolvedValue({ libraries: [library, { ...dest, files: [file] }], unreadable: 0 });
    await expect(move()).rejects.toThrow(file.name);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects stale catalog changes and in-flight cancellation without retiring the source", async () => {
    vi.mocked(listLibraries).mockResolvedValueOnce({ libraries: [library, { ...dest, revision: 13 }], unreadable: 0 });
    await expect(move()).rejects.toThrow();
    expect(uploadFile).not.toHaveBeenCalled();
    await useMountsStore().refresh();
    const controller = new AbortController();
    vi.mocked(uploadFile).mockImplementationOnce(async () => { controller.abort(); return copied; });
    await expect(move(controller.signal)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    expect(deleteFileObjects).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deleteFileObjects).mock.calls[0]![1].id).toBe(copied.id);
  });

  it.each([409, 0])("cleans a definite rejection but preserves a possibly committed copy (HTTP %s)", async status => {
    save.mockRejectedValueOnce(new ApiError("failed", status));
    await expect(move()).rejects.toThrow();
    expect(save).toHaveBeenCalledTimes(1);
    expect(deleteFileObjects).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
    if (status === 409) expect(vi.mocked(deleteFileObjects).mock.calls[0]![1].id).toBe(copied.id);
  });
});
