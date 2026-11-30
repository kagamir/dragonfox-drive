import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import { visibleEntries, type Entry, type SortDirection, type SortKey } from "@/util/fileOrder";
import DriveView from "./DriveView.vue";
import { useConfirm } from "@/composables/useConfirm";
import { usePrompt } from "@/composables/usePrompt";
import { i18n } from "@/locales";
import type { FileMeta } from "@/api/types";
import { ApiError } from "@/api/client";

// Mutable, per-test-controllable stub state. vi.hoisted makes `STUB` available
// to the vi.mock factories below (which run at module load) and to each test.
const STUB = vi.hoisted(() => ({
  currentFolderId: null as string | null,
  displayNames: {} as Record<string, string>,
  displayMimes: {} as Record<string, string>,
  displayCreatedAt: {} as Record<string, number>,
  displayCapturedAt: {} as Record<string, number>,
  setPage: vi.fn(),
  previewLoading: false,
  currentMode: "auto",
  effectiveMode: "normal",
  setFolderMode: vi.fn().mockResolvedValue(undefined),
  entries: [] as Entry[],
  files: [] as FileMeta[],
  preview: null as { meta: FileMeta; url: string; kind: string; name: string; player?: unknown } | null,
  remove: vi.fn().mockResolvedValue(undefined),
  deleteFolder: vi.fn().mockResolvedValue(undefined),
  loadTree: vi.fn().mockResolvedValue(undefined),
  refresh: vi.fn().mockResolvedValue(undefined),
  saveTextFile: vi.fn().mockResolvedValue(undefined),
  createTextFile: vi.fn().mockResolvedValue("new-id"),
  openPreview: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/workers/crypto", () => ({ cryptoApi: {}, ensureCryptoReady: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/api/files", () => ({ filesApi: {} }));
vi.mock("@/api/folders", () => ({ foldersApi: {} }));

vi.mock("@/stores/files", () => ({
  useFilesStore: () => ({
    get files() { return STUB.files; },
    loading: false, error: null, uploading: false, uploadProgress: 0,
    downloading: false, displayNames: STUB.displayNames, displayMimes: STUB.displayMimes, displayCreatedAt: STUB.displayCreatedAt, displayCapturedAt: STUB.displayCapturedAt, activeUploads: [],
    get previewLoading() { return STUB.previewLoading; },
    activeDownloads: [] as { fileId: string; name: string; progress: number; phase: string }[],
    fileParents: {},
    get preview() { return STUB.preview; },
    refresh: STUB.refresh, upload: vi.fn().mockResolvedValue(undefined),
    cancelUpload: vi.fn(), cancelDownload: vi.fn().mockResolvedValue(undefined),
    download: vi.fn().mockResolvedValue(undefined),
    remove: STUB.remove, filesWithParent: () => [], moveFile: vi.fn().mockResolvedValue(undefined),
    renameFile: vi.fn().mockResolvedValue(undefined),
    saveTextFile: STUB.saveTextFile, createTextFile: STUB.createTextFile,
    unlockFile: vi.fn(), openPreview: STUB.openPreview, closePreview: vi.fn(),
  }),
}));
vi.mock("@/stores/folders", () => ({
  PAGE_SIZE: 50,
  FolderModeUnsupportedError: class extends Error {},
  useFoldersStore: () => reactive({
    folders: [],
    get currentFolderId() { return STUB.currentFolderId; },
    get currentMode() { return STUB.currentMode; },
    get effectiveMode() { return STUB.effectiveMode; },
    setFolderMode: STUB.setFolderMode, page: 0, loading: false, error: null,
    breadcrumbs: [],
    chosenKey: null as SortKey | null, sortDir: "desc" as SortDirection, search: "",
    get sortKey(): SortKey { return this.chosenKey ?? (STUB.effectiveMode === "photos" ? "capturedAt" : "createdAt"); },
    set sortKey(key: SortKey) {
      this.chosenKey = key;
      this.sortDir = key === "capturedAt" || key === "createdAt" ? "desc" : "asc";
    },
    get combinedChildren() {
      return visibleEntries(STUB.entries, STUB, this.search, this.sortKey, this.sortDir);
    },
    get totalPages() { return Math.max(1, Math.ceil(this.combinedChildren.length / 50)); },
    get paginatedView() { return this.combinedChildren.slice(this.page * 50, (this.page + 1) * 50); },
    loadTree: STUB.loadTree, navigateTo: vi.fn(), setPage: STUB.setPage,
    createFolder: vi.fn().mockResolvedValue(undefined), renameFolder: vi.fn().mockResolvedValue(undefined),
    moveFolder: vi.fn().mockResolvedValue(undefined), deleteFolder: STUB.deleteFolder,
    folderKeyOf: () => undefined,
  }),
}));
vi.mock("@/stores/auth", () => ({
  useAuthStore: () => ({ username: "tester", logout: vi.fn().mockResolvedValue(undefined) }),
}));

vi.mock("@/components/MovePickerModal.vue", () => ({ default: { template: "<div />", props: ["open", "excludeIds"] } }));
vi.mock("@/components/FilePreviewModal.vue", () => ({
  default: {
    name: "FilePreviewModal", // findComponent({ name }) 依赖它
    template: "<div data-testid='preview-modal-stub' />",
    props: ["kind", "url", "name", "player", "onSave", "startEditing", "canPrevious", "canNext", "navigating"],
  },
}));
vi.mock("@/components/ShareDialog.vue", () => ({ default: { template: "<div />" } }));

function makeFile(id: string): FileMeta {
  return {
    id, owner_id: "u", status: "ready", total_size: 10, chunk_count: 1,
    encrypted_manifest: "m", encrypted_manifest_nonce: "n", encrypted_file_key: "k",
    encrypted_file_key_nonce: "kn", encrypted_parent_id: null, encrypted_parent_id_nonce: null,
    created_at: "", updated_at: "",
  };
}

const stubs = { RouterLink: { template: "<slot />" } };

describe("DriveView", () => {
  beforeEach(() => {
    STUB.currentFolderId = null;
    STUB.currentMode = "auto";
    STUB.effectiveMode = "normal";
    STUB.setFolderMode.mockClear();
    STUB.entries = [];
    STUB.files = [];
    STUB.preview = null;
    STUB.previewLoading = false;
    STUB.displayNames = {};
    STUB.displayMimes = {};
    STUB.displayCreatedAt = {};
    STUB.displayCapturedAt = {};
    STUB.setPage.mockClear();
    STUB.remove.mockClear();
    STUB.deleteFolder.mockClear();
    STUB.saveTextFile.mockClear();
    STUB.saveTextFile.mockResolvedValue(undefined);
    STUB.createTextFile.mockClear();
    STUB.createTextFile.mockResolvedValue("new-id");
    STUB.openPreview.mockClear();
  });

  it("renders header, breadcrumb and new-folder button at root", async () => {
    setActivePinia(createPinia());
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    await flushPromises();
    expect(w.text()).toMatch(/DragonFox/);
    expect(w.find('[data-testid="folder-mode"]').exists()).toBe(false);
    // Breadcrumb root label is i18n-driven (drive.myFiles); assert by data-testid
    // rather than locking to a translated literal so the test is locale-agnostic.
    expect(w.find('[data-testid="new-folder-btn"]').exists()).toBe(true);
  });

  it("shows a loading status until the folder tree and file listing have both arrived", async () => {
    setActivePinia(createPinia());
    let finishTree!: () => void;
    let finishFiles!: () => void;
    STUB.loadTree.mockImplementationOnce(() => new Promise<void>((done) => { finishTree = done; }));
    STUB.refresh.mockImplementationOnce(() => new Promise<void>((done) => { finishFiles = done; }));
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    expect(w.get('[role="status"]').text()).toBe(i18n.global.t("common.loading"));
    expect(w.text()).not.toContain(i18n.global.t("drive.empty"));
    finishTree();
    await flushPromises();
    expect(w.get('[role="status"]').text()).toBe(i18n.global.t("common.loading"));
    finishFiles();
    await flushPromises();
    expect(w.find('[role="status"]').exists()).toBe(false);
    expect(w.text()).toContain(i18n.global.t("drive.empty"));
    w.unmount();
  });

  it("opens photo folders in the gallery and restores the folder type after a failed save", async () => {
    setActivePinia(createPinia());
    STUB.currentFolderId = "album";
    STUB.effectiveMode = "photos";
    STUB.entries = [{ kind: "file", file: makeFile("photo") }];
    const w = mount(DriveView, { global: { stubs: { ...stubs, FileThumbnail: true }, plugins: [i18n] } });
    await flushPromises();
    expect(w.find('[data-view="gallery"]').exists()).toBe(true);
    const select = w.get('[data-testid="folder-mode"]');
    STUB.setFolderMode.mockRejectedValueOnce(new Error("offline"));
    await select.setValue("normal");
    await flushPromises();
    expect(STUB.setFolderMode).toHaveBeenCalledWith("album", "normal");
    expect((select.element as HTMLSelectElement).value).toBe("auto");
  });

  it("switches between creation time and filename in the gallery toolbar", async () => {
    setActivePinia(createPinia());
    STUB.effectiveMode = "photos";
    STUB.entries = ["a", "b", "c"].map(id => ({ kind: "file", file: makeFile(id) }));
    STUB.displayNames = { a: "fox-2.jpg", b: "fox-1.jpg", c: "fox-3.jpg" };
    STUB.displayCreatedAt = { a: 300, b: 100, c: 200 };
    const w = mount(DriveView, { global: { stubs: { ...stubs, FileThumbnail: true }, plugins: [i18n] } });
    await flushPromises();
    const covers = () => w.findAll('[data-view="gallery"] button[id^="drive-file-"]').map(el => el.attributes("title"));
    expect(covers()).toEqual(["fox-2.jpg", "fox-3.jpg", "fox-1.jpg"]);
    const picker = w.get('select[aria-label="Sort by"]');
    await picker.setValue("name");
    expect(covers()).toEqual(["fox-1.jpg", "fox-2.jpg", "fox-3.jpg"]);
    await w.get('button[aria-label="Switch to descending order"]').trigger("click");
    expect(covers()).toEqual(["fox-3.jpg", "fox-2.jpg", "fox-1.jpg"]);
    await picker.setValue("createdAt");
    await w.get('button[aria-label="Switch to ascending order"]').trigger("click");
    expect(covers()).toEqual(["fox-1.jpg", "fox-3.jpg", "fox-2.jpg"]);
    w.unmount();
  });

  it("opens the next album cover in shooting order, with a separate creation-time option", async () => {
    setActivePinia(createPinia());
    STUB.effectiveMode = "photos";
    const images = ["a", "b", "c", "d"].map(makeFile);
    STUB.entries = images.map(file => ({ kind: "file", file }));
    STUB.displayNames = { a: "IMG_20261128_121219.jpg", b: "IMG_20261128_112151.jpg",
      c: "IMG_20261129_120236.jpg", d: "IMG_20261129_120221.jpg" };
    STUB.displayCreatedAt = { a: 400, b: 300, c: 200, d: 100 };
    // Names, creation times and EXIF deliberately disagree. Two legacy files have no EXIF field.
    STUB.displayCapturedAt = { b: 1000, c: 50 };
    STUB.preview = { kind: "image", meta: images[1]!, url: "blob:b", name: STUB.displayNames.b! };
    const w = mount(DriveView, { global: { stubs: { ...stubs, FileThumbnail: true }, plugins: [i18n] } });
    await flushPromises();
    const coverIds = () => w.findAll('[data-view="gallery"] button[id^="drive-file-"]').map(el => el.attributes("id"));
    const picker = w.get<HTMLSelectElement>('select[aria-label="Sort by"]');
    expect(picker.element.value).toBe("capturedAt");
    expect(coverIds()).toEqual(["drive-file-b", "drive-file-a", "drive-file-d", "drive-file-c"]);
    expect(w.get("#drive-file-b").find('[title^="Date taken"]').exists()).toBe(true);
    expect(w.get("#drive-file-a").find('[title^="Date created"]').exists()).toBe(true);
    w.getComponent({ name: "FilePreviewModal" }).vm.$emit("navigate", 1);
    await flushPromises();
    expect(STUB.openPreview).toHaveBeenCalledWith(images[0]);
    await picker.setValue("createdAt");
    expect(coverIds()).toEqual(["drive-file-a", "drive-file-b", "drive-file-c", "drive-file-d"]);
    w.unmount();
  });

  it("follows filtered cover order across pages, skips ineligible files and updates the page after a successful switch", async () => {
    setActivePinia(createPinia());
    const current = makeFile("b");
    const target = makeFile("d");
    const other = makeFile("c");
    STUB.preview = { kind: "image", meta: current, url: "blob:b", name: "trip-b.jpg" };
    STUB.displayNames = { a: "trip-a.jpg", b: "trip-b.jpg", c: "trip-z.jpg", d: "trip-c.jpg",
      skip: "other.jpg", doc: "trip-b2.jpg", pending: "trip-b3.jpg", huge: "trip-b4.jpg" };
    STUB.displayMimes.doc = "text/plain";
    STUB.entries = [
      { kind: "file", file: current }, { kind: "file", file: makeFile("skip") },
      { kind: "file", file: makeFile("a") }, { kind: "file", file: makeFile("doc") },
      { kind: "file", file: { ...makeFile("pending"), status: "pending" } },
      { kind: "file", file: { ...makeFile("huge"), total_size: 1024 ** 3 } },
      ...Array.from({ length: 45 }, (_, i) => ({ kind: "folder" as const, folder: { name: "trip folder", id: String(i) } })),
      { kind: "file", file: other }, { kind: "file", file: target },
    ];
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    await w.get(".drive-search input").setValue("trip");
    const modal = w.getComponent({ name: "FilePreviewModal" });
    expect(modal.props("canPrevious")).toBe(true);
    expect(modal.props("canNext")).toBe(true);
    STUB.previewLoading = true;
    modal.vm.$emit("navigate", 1);
    expect(STUB.openPreview).not.toHaveBeenCalled();
    STUB.previewLoading = false;
    modal.vm.$emit("navigate", 1);
    await flushPromises();
    expect(STUB.openPreview).toHaveBeenCalledWith(target);
    expect(STUB.setPage).not.toHaveBeenCalled(); // a failed preview leaves the previous page in place
    STUB.openPreview.mockImplementationOnce(async () => {
      STUB.preview = { kind: "image", meta: target, name: "trip-c.jpg", url: "blob:d" };
    });
    modal.vm.$emit("navigate", 1);
    await flushPromises();
    expect(STUB.setPage).toHaveBeenCalledWith(1);
    w.unmount();
  });

  describe("bulk delete", () => {
    it("removes every selected file and clears selection when confirmed", async () => {
      setActivePinia(createPinia());
      STUB.entries = [
        { kind: "file", file: makeFile("f1") },
        { kind: "file", file: makeFile("f2") },
      ];
      const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
      await flushPromises();

      const boxes = w.findAll('input[type="checkbox"]');
      expect(boxes.length).toBe(2);
      await boxes[0].trigger("click");
      await boxes[1].trigger("click");
      await flushPromises();
      // bulk action bar is visible while there is a selection
      expect(w.find('[data-testid="bulk-action-bar"]').exists()).toBe(true);

      await w.find('[data-testid="bulk-delete-btn"]').trigger("click");

      useConfirm()._resolve(true);
      await flushPromises();

      expect(STUB.remove).toHaveBeenCalledTimes(2);
      // selection cleared → bulk bar hidden
      expect(w.find('[data-testid="bulk-action-bar"]').exists()).toBe(false);
    });

    it("deletes nothing when the confirm dialog is cancelled", async () => {
      setActivePinia(createPinia());
      STUB.entries = [
        { kind: "file", file: makeFile("f1") },
        { kind: "file", file: makeFile("f2") },
      ];
      const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
      await flushPromises();

      const boxes = w.findAll('input[type="checkbox"]');
      await boxes[0].trigger("click");
      await boxes[1].trigger("click");
      await flushPromises();

      await w.find('[data-testid="bulk-delete-btn"]').trigger("click");

      useConfirm()._resolve(false);
      await flushPromises();

      expect(STUB.remove).not.toHaveBeenCalled();
      // selection preserved on cancel → bulk bar still visible
      expect(w.find('[data-testid="bulk-action-bar"]').exists()).toBe(true);
    });
  });

  it("new-text-file button prompts for a name and opens the editor modal", async () => {
    setActivePinia(createPinia());
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    await flushPromises();
    await w.find('[data-testid="new-text-file-btn"]').trigger("click");
    await flushPromises();
    // usePrompt renders through global state; resolve it by driving the
    // composable directly (same pattern as the rename tests).
    const prompt = usePrompt();
    expect(prompt.state.value.open).toBe(true);
    prompt._submit("notes.txt");
    await flushPromises();
    const modal = w.findComponent({ name: "FilePreviewModal" });
    expect(modal.exists()).toBe(true);
    expect(modal.props("startEditing")).toBe(true);
    expect(modal.props("name")).toBe("notes.txt");
  });

  it("the new-file editor's onSave creates the file", async () => {
    setActivePinia(createPinia());
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    await flushPromises();
    await w.find('[data-testid="new-text-file-btn"]').trigger("click");
    const prompt = usePrompt();
    prompt._submit("notes.txt");
    await flushPromises();
    const modal = w.findComponent({ name: "FilePreviewModal" });
    const onSave = modal.props("onSave") as (t: string) => Promise<void>;
    await onSave("hello");
    expect(STUB.createTextFile).toHaveBeenCalledWith("notes.txt", "hello");
  });

  it("a successful new-file save opens the created file in preview mode", async () => {
    setActivePinia(createPinia());
    // The store's `files` list must already contain the row saveNewText looks
    // up by the id createTextFile resolved with ("new-id" per the stub).
    STUB.files = [makeFile("new-id")];
    const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
    await flushPromises();
    await w.find('[data-testid="new-text-file-btn"]').trigger("click");
    const prompt = usePrompt();
    prompt._submit("notes.txt");
    await flushPromises();
    const modal = w.findComponent({ name: "FilePreviewModal" });
    const onSave = modal.props("onSave") as (t: string) => Promise<void>;
    await onSave("hello");
    expect(STUB.createTextFile).toHaveBeenCalledWith("notes.txt", "hello");
    expect(STUB.openPreview).toHaveBeenCalledWith(
      expect.objectContaining({ id: "new-id" }),
    );
  });

  describe("existing-file save via the preview editor", () => {
    function openPreviewFor(id: string) {
      STUB.preview = { meta: makeFile(id), url: "", kind: "text", name: id };
    }

    it("rethrows a 409 conflict from saveTextFile (onSave rejects)", async () => {
      setActivePinia(createPinia());
      openPreviewFor("f1");
      STUB.saveTextFile.mockRejectedValueOnce(new ApiError("conflict", 409));
      const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
      await flushPromises();
      const modal = w.findComponent({ name: "FilePreviewModal" });
      const onSave = modal.props("onSave") as (t: string) => Promise<void>;
      await expect(onSave("hello")).rejects.toMatchObject({ status: 409 });
      expect(STUB.saveTextFile).toHaveBeenCalledWith("f1", "hello");
    });

    it("rethrows a generic failure from saveTextFile (onSave rejects)", async () => {
      setActivePinia(createPinia());
      openPreviewFor("f1");
      STUB.saveTextFile.mockRejectedValueOnce(new Error("network boom"));
      const w = mount(DriveView, { global: { stubs, plugins: [i18n] } });
      await flushPromises();
      const modal = w.findComponent({ name: "FilePreviewModal" });
      const onSave = modal.props("onSave") as (t: string) => Promise<void>;
      await expect(onSave("hello")).rejects.toThrow("network boom");
    });
  });
});
