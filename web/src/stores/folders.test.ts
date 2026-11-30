import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { nextTick, ref } from "vue";
import type { Entry } from "@/util/fileOrder";

const { listMock, createMock, patchMock, removeMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  createMock: vi.fn(),
  patchMock: vi.fn().mockResolvedValue({ ok: true }),
  removeMock: vi.fn().mockResolvedValue({ ok: true, deleted_folders: 0, deleted_files: 0 }),
}));

vi.mock("@/api/folders", () => ({
  foldersApi: {
    list: listMock,
    create: (b: unknown) => {
      createMock(b);
      return Promise.resolve({ id: "new-id" });
    },
    patch: patchMock,
    remove: removeMock,
  },
}));

const {
  decryptParentIdMock,
  unwrapFolderKeyMock,
  decryptFolderNameMock,
  newFolderKeyMock,
  wrapFolderKeyMock,
  encryptFolderNameMock,
  encryptParentIdMock,
} = vi.hoisted(() => ({
  decryptParentIdMock: vi.fn(),
  unwrapFolderKeyMock: vi.fn(),
  decryptFolderNameMock: vi.fn(),
  newFolderKeyMock: vi.fn(() => new Uint8Array(32)),
  wrapFolderKeyMock: vi.fn().mockResolvedValue({ ciphertext: new Uint8Array([1]), iv: new Uint8Array([2]) }),
  encryptFolderNameMock: vi.fn().mockResolvedValue({ ciphertext: new Uint8Array([3]), iv: new Uint8Array([4]) }),
  encryptParentIdMock: vi.fn().mockResolvedValue({ ciphertext: new Uint8Array([5]), iv: new Uint8Array([6]) }),
}));

vi.mock("@/workers/crypto", () => ({
  cryptoApi: {
    decryptParentId: decryptParentIdMock,
    unwrapFolderKey: unwrapFolderKeyMock,
    decryptFolderName: decryptFolderNameMock,
    newFolderKey: newFolderKeyMock,
    wrapFolderKey: wrapFolderKeyMock,
    encryptFolderName: encryptFolderNameMock,
    encryptParentId: encryptParentIdMock,
  },
  ensureCryptoReady: vi.fn().mockResolvedValue(undefined),
}));

interface ListedFile {
  id: string;
  status?: string;
  created_at?: string;
  total_size?: number;
}

const { filesWithParentMock, filesRefreshMock, metadata } = vi.hoisted(() => ({
  filesWithParentMock: vi.fn<(_parent: string | null) => ListedFile[]>(() => []),
  filesRefreshMock: vi.fn().mockResolvedValue(undefined),
  metadata: { names: {} as Record<string, string>, createdAt: {} as Record<string, number>, capturedAt: {} as Record<string, number> },
}));
vi.mock("@/api/files", () => ({ filesApi: {} }));
vi.mock("@/stores/files", () => ({
  useFilesStore: () => ({
    filesWithParent: filesWithParentMock, refresh: filesRefreshMock,
    displayMimes: { jpg: "image/jpeg", raw: "application/octet-stream", vid: "video/mp4", doc: "application/pdf" },
    displayNames: metadata.names,
    displayCreatedAt: metadata.createdAt, displayCapturedAt: metadata.capturedAt,
  }),
}));

import { PAGE_SIZE, useFoldersStore } from "./folders";
import { useAuthStore } from "./auth";

const ENC = "AA==";

function row(id: string, parentId: string | null) {
  return {
    id,
    encrypted_parent_id: parentId === null ? null : ENC,
    encrypted_parent_id_nonce: parentId === null ? null : ENC,
    encrypted_folder_key: ENC,
    encrypted_folder_key_nonce: ENC,
    encrypted_name: ENC,
    encrypted_name_nonce: ENC,
    created_at: "2026-06-24T00:00:00Z",
    updated_at: "2026-06-24T00:00:00Z",
  };
}

function ids(entries: Entry[]) {
  return entries.map((entry) => entry.kind === "folder" ? entry.folder.id : entry.file.id);
}

function folder(id: string, name: string, createdAt: string) {
  return { id, name, createdAt, parentId: null, folderKey: new Uint8Array(32) };
}

describe("folders store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    listMock.mockReset();
    createMock.mockClear();
    patchMock.mockClear();
    removeMock.mockClear();
    decryptParentIdMock.mockReset();
    unwrapFolderKeyMock.mockReset();
    decryptFolderNameMock.mockReset();
    filesWithParentMock.mockReset();
    filesWithParentMock.mockReturnValue([]);
    filesRefreshMock.mockClear();
    metadata.names = { raw: "camera.DNG", doc: "misleading.jpg" };
    metadata.createdAt = {};
    metadata.capturedAt = {};
  });

  it("loadTree decrypts shape, unwraps the key chain, and decrypts names", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    const rootKey = new Uint8Array(32).fill(1);
    const childKey = new Uint8Array(32).fill(2);
    listMock.mockResolvedValue({ folders: [row("root", null), row("child", "root")] });
    decryptParentIdMock.mockResolvedValueOnce("root").mockResolvedValue("x");
    unwrapFolderKeyMock.mockResolvedValueOnce(rootKey).mockResolvedValueOnce(childKey);
    decryptFolderNameMock.mockResolvedValueOnce("Root").mockResolvedValueOnce("Child");

    const folders = useFoldersStore();
    await folders.loadTree();

    expect(folders.folders.length).toBe(2);
    const root = folders.folders.find((f) => f.id === "root")!;
    const child = folders.folders.find((f) => f.id === "child")!;
    expect(root.parentId).toBeNull();
    expect(root.name).toBe("Root");
    expect(child.parentId).toBe("root");
    expect(child.name).toBe("Child");
  });


  it("infers from every directly contained ready file rather than the current page", () => {
    const folders = useFoldersStore();
    expect(folders.effectiveMode).toBe("normal");
    const records = Array.from({ length: 52 }, (_, i) => ({ id: i < 26 ? "jpg" : "vid", status: "ready" }));
    filesWithParentMock.mockReturnValue([...records, { id: "raw", status: "ready" }, { id: "doc", status: "pending" }]);
    folders.navigateTo("album");
    expect(folders.currentMode).toBe("auto");
    expect(folders.effectiveMode).toBe("photos");
    expect(filesWithParentMock).toHaveBeenCalledWith("album");
    folders.navigateTo(null);
    filesWithParentMock.mockReturnValue(records);
    folders.navigateTo("other");
    expect(folders.effectiveMode).toBe("normal");
    folders.navigateTo("empty");
    filesWithParentMock.mockReturnValue([]);
    expect(folders.effectiveMode).toBe("normal");
  });

  it("reads the Android-compatible AES-GCM type vector and tolerates damaged optional metadata", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i);
    useAuthStore().masterKey = key;
    unwrapFolderKeyMock.mockResolvedValue(key);
    decryptFolderNameMock.mockResolvedValue("Album");
    listMock.mockResolvedValue({ folders: [
      { ...row("album", null), encrypted_type: "N2q5b6qWUC8paaRe/2ZzmDDTvu7nMg==", encrypted_type_nonce: "AAECAwQFBgcICQoL" },
      { ...row("broken", null), encrypted_type: "AA==", encrypted_type_nonce: "AA==" },
    ] });
    const folders = useFoldersStore();
    await folders.loadTree();
    folders.navigateTo("album");
    expect(folders.currentMode).toBe("photos");
    folders.navigateTo("broken");
    expect(folders.currentMode).toBe("auto");
    expect(folders.breadcrumbs[0].name).toBe("Album");
  });

  it("round-trips encrypted overrides across reloads and clears both fields on auto", async () => {
    const auth = useAuthStore();
    const key = new Uint8Array(32).fill(7);
    auth.masterKey = key;
    unwrapFolderKeyMock.mockResolvedValue(key);
    decryptFolderNameMock.mockResolvedValue("Album");
    listMock.mockResolvedValue({ folders: [row("album", null)] });
    patchMock.mockResolvedValue({ ok: true, folder_type_updated: true });
    const folders = useFoldersStore();
    await folders.loadTree();
    folders.navigateTo("album");
    expect(folders.currentMode).toBe("auto");
    await folders.setFolderMode("album", "photos");
    expect(folders.effectiveMode).toBe("photos");
    const [, metadata] = patchMock.mock.calls.at(-1)!;
    expect(Object.keys(metadata).sort()).toEqual(["encrypted_type", "encrypted_type_nonce"]);
    expect(atob(metadata.encrypted_type).length).toBe(6 + 16);
    expect(atob(metadata.encrypted_type_nonce).length).toBe(12);
    await folders.setFolderMode("album", "normal");
    expect(folders.currentMode).toBe("normal");
    listMock.mockResolvedValue({ folders: [{ ...row("album", null), ...metadata }] });
    await folders.loadTree();
    expect(folders.currentMode).toBe("photos");
    await folders.renameFolder("album", "Renamed");
    expect(patchMock.mock.calls.at(-1)![1]).not.toHaveProperty("encrypted_type");
    expect(folders.currentMode).toBe("photos");
    await folders.setFolderMode("album", "auto");
    expect(patchMock).toHaveBeenLastCalledWith("album", { encrypted_type: null, encrypted_type_nonce: null });
    expect(folders.currentMode).toBe("auto");

    patchMock.mockResolvedValueOnce({ ok: true });
    await expect(folders.setFolderMode("album", "normal")).rejects.toThrow();
    expect(folders.currentMode).toBe("auto");
  });

  it("orphans (parent not in set) are surfaced as root", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [row("orphan", "ghost")] });
    decryptParentIdMock.mockResolvedValueOnce("ghost");
    unwrapFolderKeyMock.mockResolvedValueOnce(new Uint8Array(32));
    decryptFolderNameMock.mockResolvedValueOnce("O");

    const folders = useFoldersStore();
    await folders.loadTree();
    expect(folders.folders[0].parentId).toBeNull();
  });

  it("moveFolder rejects moving a folder into its own descendant", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [row("a", null), row("b", "a")] });
    decryptParentIdMock.mockResolvedValueOnce("a").mockResolvedValue("x");
    unwrapFolderKeyMock.mockResolvedValue(new Uint8Array(32));
    decryptFolderNameMock.mockResolvedValue("n");
    const folders = useFoldersStore();
    await folders.loadTree();

    await expect(folders.moveFolder("a", "b")).rejects.toThrow(/descendant/i);
    expect(patchMock).not.toHaveBeenCalled();
  });

  it("paginatedView returns the combined children list", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [row("a", null), row("b", null)] });
    decryptParentIdMock.mockResolvedValue("x");
    unwrapFolderKeyMock.mockResolvedValue(new Uint8Array(32));
    decryptFolderNameMock.mockResolvedValue("n");
    const folders = useFoldersStore();
    await folders.loadTree();

    expect(folders.paginatedView.length).toBe(2);
    expect(folders.totalPages).toBe(1);
  });

  it("orders by original creation date by default and keeps folder rows first in either direction", () => {
    const uploaded = "2026-01-15 00:00:00";
    filesWithParentMock.mockReturnValue([
      { id: "tie-b", created_at: uploaded },
      { id: "older", created_at: uploaded },
      { id: "legacy", created_at: "2015-03-01 00:00:00" },
      { id: "tie-a", created_at: uploaded },
      { id: "tie-first", created_at: uploaded },
    ]);
    const sameDate = Date.parse("2021-06-11T03:00:00Z");
    metadata.createdAt = { older: Date.parse("2015-02-28T23:45:00Z"), "tie-b": sameDate, "tie-a": sameDate, "tie-first": sameDate };
    metadata.names = { older: "Beta", legacy: "Gamma", "tie-first": "Alps", "tie-a": "Zen", "tie-b": "Zen" };

    const folders = useFoldersStore();
    folders.folders = [
      folder("album-old", "Zen", "2010-03-01 00:00:00"),
      folder("album-new", "Alps", "2012-03-01 00:00:00"),
    ];
    expect(folders.sortKey).toBe("createdAt");
    expect(folders.sortDir).toBe("desc");
    expect(ids(folders.paginatedView)).toEqual(["album-new", "album-old", "tie-first", "tie-a", "tie-b", "legacy", "older"]);
    folders.sortDir = "asc";
    expect(ids(folders.paginatedView)).toEqual(["album-old", "album-new", "older", "legacy", "tie-first", "tie-a", "tie-b"]);

    folders.sortKey = "name";
    expect(ids(folders.paginatedView)).toEqual(["album-new", "album-old", "tie-first", "older", "legacy", "tie-a", "tie-b"]);
    folders.sortDir = "desc";
    expect(ids(folders.paginatedView)).toEqual(["album-old", "album-new", "tie-a", "tie-b", "legacy", "older", "tie-first"]);
  });

  it("restores independent album and file sorting as auto folders are recognized", () => {
    const ready = ref<ListedFile[]>([]);
    filesWithParentMock.mockImplementation(() => ready.value);
    const folders = useFoldersStore();
    folders.folders = [folder("camera", "Camera", "2020-01-01")];
    folders.navigateTo("camera");
    folders.sortKey = "name";
    expect(folders.sortDir).toBe("asc");
    // Decrypted names become available after navigation, turning auto mode into photos.
    ready.value = [{ id: "jpg", status: "ready" }];
    expect(folders.sortKey).toBe("capturedAt");
    expect(folders.sortDir).toBe("desc");
    folders.sortKey = "createdAt";
    folders.sortDir = "asc";
    folders.navigateTo(null);
    expect(folders.sortKey).toBe("name");
    folders.navigateTo("camera");
    expect([folders.sortKey, folders.sortDir]).toEqual(["createdAt", "asc"]);
  });

  it("paginates and filters albums by capture time with stable same-second ties", () => {
    const files = Array.from({ length: PAGE_SIZE + 2 }, (_, i) => {
      const id = String(i).padStart(2, "0");
      metadata.names[id] = `IMG_20261128_1220${id}.jpg`;
      metadata.createdAt[id] = 100 - i;
      metadata.capturedAt[id] = Date.UTC(2024, 9, 18, 9, 30, i);
      return { id, status: "ready" };
    }).reverse();
    metadata.names["20"] = metadata.names["21"]!;
    metadata.capturedAt["20"] = metadata.capturedAt["21"]!;
    metadata.capturedAt["00"] = Date.parse("2026-11-29T23:00:00Z");
    filesWithParentMock.mockReturnValue(files);
    const folders = useFoldersStore();
    folders.folders = [folder("camera", "Camera", "2020-01-01")];
    folders.navigateTo("camera");
    expect(ids(folders.paginatedView).slice(0, 3)).toEqual(["00", "51", "50"]);
    expect(ids(folders.combinedChildren).slice(31, 33)).toEqual(["20", "21"]);
    folders.setPage(1);
    expect(ids(folders.paginatedView)).toEqual(["02", "01"]);
    folders.search = "122021";
    expect(ids(folders.combinedChildren)).toEqual(["20", "21"]);
    folders.sortDir = "asc";
    expect(ids(folders.combinedChildren)).toEqual(["20", "21"]);
  });

  it("sorts and searches the whole directory before cutting it into pages", async () => {
    const records = Array.from({ length: PAGE_SIZE + 1 }, (_, i) => ({ id: String(i) }));
    for (const [i, file] of records.entries()) {
      metadata.names[file.id] = i === 1 || i === PAGE_SIZE ? `Travel ${i}` : `Notes ${i}`;
      metadata.createdAt[file.id] = Date.UTC(2010, 0, i + 1);
    }
    filesWithParentMock.mockReturnValue(records);

    const folders = useFoldersStore();
    expect(folders.paginatedView).toHaveLength(PAGE_SIZE);
    expect(ids(folders.paginatedView)[0]).toBe(String(PAGE_SIZE));
    expect(folders.totalPages).toBe(2);
    folders.setPage(1);
    expect(ids(folders.paginatedView)).toEqual(["0"]);
    folders.search = "  TRAVEL  ";
    await nextTick();
    expect(folders.page).toBe(0);
    expect(ids(folders.paginatedView)).toEqual([String(PAGE_SIZE), "1"]);
    expect(folders.totalPages).toBe(1);
  });

  it.each([
    ["status", "asc", ["ready", "uploading", "pending"]],
    ["status", "desc", ["pending", "uploading", "ready"]],
    ["size", "asc", ["uploading", "pending", "ready"]],
    ["size", "desc", ["ready", "pending", "uploading"]],
  ] as const)("retains %s sorting in %s order", (key, direction, expected) => {
    filesWithParentMock.mockReturnValue([
      { id: "pending", status: "pending", total_size: 20 },
      { id: "ready", status: "ready", total_size: 30 },
      { id: "uploading", status: "uploading", total_size: 10 },
    ]);
    const folders = useFoldersStore();
    folders.folders = [folder("top", "Top", "2020-01-01T00:00:00Z")];
    folders.sortKey = key;
    folders.sortDir = direction;
    expect(ids(folders.paginatedView)).toEqual(["top", ...expected]);
  });

  it("createFolder posts wrapped key + encrypted name/parent and appends locally", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [] });
    const folders = useFoldersStore();
    await folders.loadTree();

    await folders.createFolder("New");
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ encrypted_name: expect.any(String) }),
    );
    expect(folders.folders.find((f) => f.id === "new-id")?.name).toBe("New");
  });

  it("deleteFolder sends the descendant set and removes locally", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [row("root", null), row("sub", "root")] });
    decryptParentIdMock.mockResolvedValueOnce("root").mockResolvedValue("x");
    unwrapFolderKeyMock.mockResolvedValue(new Uint8Array(32));
    decryptFolderNameMock.mockResolvedValue("n");
    filesWithParentMock.mockImplementation((pid: string | null) =>
      pid === "sub" ? [{ id: "file1" }] : [],
    );
    removeMock.mockResolvedValue({ ok: true, deleted_folders: 2, deleted_files: 1 });

    const folders = useFoldersStore();
    await folders.loadTree();
    await folders.deleteFolder("root");

    expect(removeMock).toHaveBeenCalledWith(
      "root",
      expect.objectContaining({
        folder_ids: expect.arrayContaining(["root", "sub"]),
        file_ids: ["file1"],
      }),
    );
    expect(folders.folders.length).toBe(0);
  });

  it("deleteFolder refreshes the files cache before computing the cascade", async () => {
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    listMock.mockResolvedValue({ folders: [row("root", null), row("sub", "root")] });
    decryptParentIdMock.mockResolvedValueOnce("root").mockResolvedValue("x");
    unwrapFolderKeyMock.mockResolvedValue(new Uint8Array(32));
    decryptFolderNameMock.mockResolvedValue("n");
    filesWithParentMock.mockReturnValue([]);
    removeMock.mockResolvedValue({ ok: true, deleted_folders: 2, deleted_files: 0 });

    const folders = useFoldersStore();
    await folders.loadTree();

    filesRefreshMock.mockClear();
    removeMock.mockClear();
    await folders.deleteFolder("root");

    // refresh must run before the cascade DELETE is sent so the parent cache
    // (fileParents) is fresh when filesWithParent is read.
    expect(filesRefreshMock).toHaveBeenCalled();
    expect(filesRefreshMock.mock.invocationCallOrder[0]).toBeLessThan(
      removeMock.mock.invocationCallOrder[0],
    );
  });
});
