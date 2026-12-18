<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { useAuthStore } from "@/stores/auth";
import { useFilesStore } from "@/stores/files";
import { useMountsStore } from "@/stores/mounts";
import { moveAcrossLibraries, MoveError, type MoveProgress } from "@/stores/crossMove";
import { isMounted, mountId, mountRoot } from "@/util/mountId";
import { useFoldersStore, FolderModeUnsupportedError, PAGE_SIZE, type FolderMode } from "@/stores/folders";
import { useConfirm } from "@/composables/useConfirm";
import { useLibraryUpdates } from "@/composables/useExternalLibraries";
import { usePrompt } from "@/composables/usePrompt";
import { useToast } from "@/composables/useToast";
import type { FileMeta } from "@/api/types";
import { ApiError } from "@/api/client";
import { mediaKind } from "@/util/media";
import { canPreview } from "@/crypto/preview";
import AppHeader from "@/components/AppHeader.vue";
import UploadDropzone from "@/components/UploadDropzone.vue";
import UploadQueueDrawer from "@/components/UploadQueueDrawer.vue";
import DownloadQueueDrawer from "@/components/DownloadQueueDrawer.vue";
import FileList from "@/components/FileList.vue";
import { menuFor, parseKey, type Entry, type MenuHandlers } from "@/components/fileMenu";
import type { SortKey } from "@/util/fileOrder";
import DfBreadcrumbs from "@/components/ui/DfBreadcrumbs.vue";
import DfButton from "@/components/ui/DfButton.vue";
import DfSegmented from "@/components/ui/DfSegmented.vue";
import DfInput from "@/components/ui/DfInput.vue";
import DfSpinner from "@/components/ui/DfSpinner.vue";
import DfModal from "@/components/ui/DfModal.vue";
import DfContextMenu from "@/components/ui/DfContextMenu.vue";
import FilePreviewModal from "@/components/FilePreviewModal.vue";
import MovePickerModal from "@/components/MovePickerModal.vue";
import ShareDialog from "@/components/ShareDialog.vue";
import { Images, Folder, List, LayoutGrid, FolderPlus, FilePlus, Search, ArrowDownWideNarrow, ArrowUpNarrowWide } from "lucide-vue-next";

const props = defineProps<{ mount?: string; folder?: string }>();
const router = useRouter();
const { t } = useI18n();
const mounts = useMountsStore();
const auth = useAuthStore();
const files = useFilesStore();
const folders = useFoldersStore();
const confirm = useConfirm();
const prompt = usePrompt();
const toast = useToast();

const fileInput = ref<HTMLInputElement | null>(null);
const moveTarget = ref<{ kind: "folder" | "file"; id: string } | null>(null);
const bulkMoveSelection = ref<string[]>([]);
const shareTarget = ref<FileMeta | null>(null);
const newTextFileName = ref<string | null>(null);
let newTextParent: string | null = null;
const view = ref<"list" | "grid">("list");
const selection = ref<string[]>([]);
const bulkMoving = ref(false);
const moveProgress = ref<MoveProgress | null>(null);
let moveAbort: AbortController | null = null;
const ctxMenu = ref<InstanceType<typeof DfContextMenu> | null>(null);
const ctxTarget = ref<Entry | null>(null);

const openingDrive = ref(true);
function openMount() {
  const target = props.mount ? mountId(props.mount, props.folder) : null;
  if (target && !mounts.folders.some(folder => folder.id === target)) {
    toast.error(t("external.missing"));
    folders.navigateTo(null);
    return;
  }
  if (target !== folders.currentFolderId && (target || isMounted(folders.currentFolderId))) {
    folders.navigateTo(target);
  }
}
watch(() => [props.mount, props.folder], () => { if (!openingDrive.value) openMount(); });
function navigate(id: string | null) {
  folders.navigateTo(id);
  // Keep deep links and browser Back inside the same drive view. URLs
  // contain opaque IDs only, even for nested provider directories.
  if (isMounted(id) || props.mount) {
    const [, mount, folder] = id?.split(":") ?? [];
    void router.push({ name: "drive", query: mount ? { mount, folder } : {} });
  }
}
let active = true;
useLibraryUpdates(async () => {
  if (!auth.masterKey) return;
  await mounts.refresh();
  if (!active || mounts.loadError || openingDrive.value) return;
  const current = folders.currentFolderId;
  if (current && isMounted(current) && !folders.navigation.has(current)) {
    if (files.preview?.kind !== "text") files.closePreview();
    cancelMove();
    navigate(null);
    toast.info(t("external.missing"));
  }
});
onMounted(async () => {
  try {
    const loadingMounts = auth.masterKey ? mounts.refresh() : undefined;
    await folders.loadTree();
    await Promise.all([loadingMounts, files.refresh()]);
    if (!active) return;
    openMount();
  } finally {
    openingDrive.value = false;
  }
});

onBeforeUnmount(() => {
  active = false;
  moveAbort?.abort();
  files.closePreview();
  mounts.clear();
});

function pickFile() { fileInput.value?.click(); }
async function onFilesChosen(list: File[]) {
  if (openingDrive.value) return;
  const target = folders.currentFolderId;
  for (const f of list) {
    if (!active) break;
    try { await files.upload(f, target); } catch { /* store surfaces */ }
  }
  if (active && !isMounted(target)) await folders.loadTree();
}
async function onFileChosen(e: Event) {
  const target = e.target as HTMLInputElement;
  if (target.files?.length) await onFilesChosen(Array.from(target.files));
  target.value = "";
}

function openFile(f: FileMeta) {
  void files.openPreview(f).catch(() => {});
}
async function closePreview() {
  const photoId = files.preview?.kind === "image" ? files.preview.meta.id : null;
  files.closePreview();
  if (photoId) {
    await nextTick();
    document.getElementById("drive-file-" + photoId)?.focus();
  }
}
const photos = computed(() => {
  const items: { file: FileMeta; page: number }[] = [];
  folders.combinedChildren.forEach((entry, index) => {
    if (entry.kind !== "file") return;
    const file = entry.file;
    if (file.status === "ready" && canPreview("image", file.total_size) && mediaKind(files.displayMimes[file.id], files.displayNames[file.id]) === "image") {
      items.push({ file, page: Math.floor(index / PAGE_SIZE) });
    }
  });
  return items;
});
const photoIndex = computed(() => files.preview?.kind === "image"
  ? photos.value.findIndex(({ file }) => file.id === files.preview?.meta.id) : -1);

async function navigatePhoto(direction: -1 | 1) {
  if (photoIndex.value < 0 || files.previewLoading) return;
  const target = photos.value[photoIndex.value + direction];
  if (!target) return;
  await files.openPreview(target.file);
  if (files.preview?.meta.id === target.file.id && files.preview.url) {
    if (target.page !== folders.page) folders.setPage(target.page);
  }
}
function download(f: FileMeta) { void files.download(f).catch(() => {}); }
function share(f: FileMeta) { shareTarget.value = f; }
async function newTextFile() {
  newTextParent = folders.currentFolderId;
  const name = await prompt.prompt({
    message: t("drive.fileName"),
    title: t("drive.newTextFile"),
    confirmText: t("drive.create"),
  });
  if (name) newTextFileName.value = name;
}
async function saveExistingText(text: string): Promise<void> {
  const meta = files.preview?.meta;
  if (!meta) throw new Error("no file is open for preview");
  try {
    await files.saveTextFile(meta.id, text);
    toast.success(t("toast.saved"));
  } catch (e) {
    toast.error(
      e instanceof ApiError && e.status === 409
        ? t("toast.saveConflict")
        : t("toast.saveFailed"),
    );
    throw e; // keep the editor open with the draft
  }
}
async function saveNewText(text: string): Promise<void> {
  const name = newTextFileName.value;
  if (!name) return;
  try {
    // A different tab may have disconnected this mount while editing.
    if (newTextParent !== folders.currentFolderId) throw new Error(t("external.missing"));
    const id = await files.createTextFile(name, text);
    newTextFileName.value = null;
    toast.success(t("toast.saved"));
    // Reopen the created file in view mode so the flow continues seamlessly.
    const meta = isMounted(id) ? mounts.listing.files.get(id) : files.files.find((f) => f.id === id);
    if (meta) void files.openPreview(meta).catch(() => {});
  } catch (e) {
    toast.error(t("toast.saveFailed"));
    throw e;
  }
}
async function removeFile(f: FileMeta) {
  if (await confirm.confirm({ message: t("drive.deleteFile", { name: files.displayNames[f.id] ?? f.id }), danger: true, confirmText: t("common.delete") })) {
    try {
      await files.remove(f.id);
      if (!isMounted(f.id)) await folders.loadTree();
      toast.success(t("toast.deleted"));
    } catch (e) { toast.error((e as Error).message); }
  }
}
async function newFolder() {
  const parent = folders.currentFolderId;
  const name = await prompt.prompt({ message: t("drive.folderName"), title: t("drive.createFolderTitle"), placeholder: t("drive.newFolder"), confirmText: t("drive.create") });
  if (name) {
    if (parent !== folders.currentFolderId) return toast.error(t("external.missing"));
    try { await folders.createFolder(name); toast.success(t("toast.created")); }
    catch (e) { toast.error((e as Error).message); }
  }
}
async function renameFolder(id: string, current: string) {
  const name = await prompt.prompt({ message: t("drive.folderName"), title: t("drive.renameTitle"), initial: current, confirmText: t("common.save") });
  if (name && name !== current) {
    try { await folders.renameFolder(id, name); toast.success(t("toast.renamed")); }
    catch (e) { toast.error((e as Error).message); }
  }
}
async function renameFile(f: FileMeta) {
  const current = files.displayNames[f.id] ?? f.id;
  const name = await prompt.prompt({
    message: t("drive.fileName"),
    title: t("drive.renameTitle"),
    initial: current,
    confirmText: t("common.save"),
  });
  if (name && name !== current) {
    try { await files.renameFile(f.id, name); toast.success(t("toast.renamed")); }
    catch (e) { toast.error((e as Error).message); }
  }
}
function moveFolder(id: string) { moveTarget.value = { kind: "folder", id }; }
function moveFile(id: string) { moveTarget.value = { kind: "file", id }; }
function bulkMove() {
  if (!selection.value.length) return;
  bulkMoveSelection.value = selection.value
    .filter((k) => k.startsWith("folder"))
    .map((k) => k.slice("folder".length));
  bulkMoving.value = true;
}
const moveExcludeIds = computed<string[]>(() => {
  if (bulkMoving.value) return bulkMoveSelection.value;
  if (moveTarget.value && moveTarget.value.kind === "folder") return [moveTarget.value.id];
  return [];
});
const includesMountRoot = computed(() => selection.value.some(key => {
  const { id } = parseKey(key);
  return mountRoot(id) === id;
}));
const localMoveOnly = computed(() => moveExcludeIds.value.some(id => mountRoot(id) === id) ||
  containsMount(moveExcludeIds.value));
function containsMount(ids: string[]) {
  if (!ids.length) return false;
  const selected = new Set(ids);
  for (const node of mounts.folders) {
    if (!("provider" in node)) continue;
    let parent = node.parentId;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      if (selected.has(parent)) return true;
      seen.add(parent);
      parent = folders.navigation.get(parent)?.parentId ?? null;
    }
  }
  return false;
}
function mountNotice(ids: string[]) {
  return containsMount(ids) ? " " + t("external.parentDeleted") : "";
}
async function bulkDelete() {
  if (!selection.value.length || includesMountRoot.value) return;
  const message = t("drive.deleteBulk", { n: selection.value.length }) + mountNotice(selection.value.map(key => parseKey(key).id));
  if (await confirm.confirm({ message, danger: true, confirmText: t("common.delete") })) {
    let ok = 0, fail = 0;
    for (const key of [...selection.value]) {
      try {
        const { kind, id } = parseKey(key);
        if (kind === "folder") await folders.deleteFolder(id);
        else await files.remove(id);
        ok++;
      } catch { fail++; }
    }
    selection.value = [];
    if (fail === 0) toast.success(t("toast.deleted"));
    else if (ok === 0) toast.error(t("toast.deleteFailed"));
    else toast.error(t("toast.deletedSome", { ok, fail }));
    await folders.loadTree();
  }
}
async function onMovePicked(dest: string | null) {
  if (moveProgress.value) return;
  const from = folders.currentFolderId;
  if (mountRoot(dest) !== mountRoot(from)) {
    const items = bulkMoving.value ? selection.value.map(parseKey) : moveTarget.value ? [moveTarget.value] : [];
    cancelMove();
    if (!items.length) return;
    const controller = new AbortController();
    moveAbort = controller;
    moveProgress.value = { index: 0, count: 0, ratio: 0, name: "" };
    try {
      await moveAcrossLibraries(items, from, dest, controller.signal, progress => { moveProgress.value = progress; });
      if (active) toast.success(t("toast.moved"));
    } catch (e) {
      if (!active) return;
      if (controller.signal.aborted) {
        toast.info(t("drive.moveCancelled"));
        await folders.loadTree();
        if (active) await Promise.all([mounts.refresh(), files.refresh()]);
      } else {
        toast.error(e instanceof MoveError ? e.message : t("drive.moveInterrupted"));
      }
    } finally {
      moveAbort = null;
      moveProgress.value = null;
      selection.value = [];
    }
    return;
  }
  if (bulkMoving.value) {
    bulkMoving.value = false;
    bulkMoveSelection.value = [];
    let ok = 0, fail = 0;
    for (const key of [...selection.value]) {
      try {
        const { kind, id } = parseKey(key);
        if (kind === "folder") await folders.moveFolder(id, dest);
        else await files.moveFile(id, dest);
        ok++;
      } catch { fail++; }
    }
    selection.value = [];
    if (fail === 0) toast.success(t("toast.moved"));
    else if (ok === 0) toast.error(t("toast.moveFailed"));
    else toast.error(t("toast.movedSome", { ok, fail }));
    return;
  }
  const tgt = moveTarget.value; moveTarget.value = null;
  if (!tgt) return;
  try {
    if (tgt.kind === "folder") await folders.moveFolder(tgt.id, dest);
    else await files.moveFile(tgt.id, dest);
    toast.success(t("toast.moved"));
  } catch { toast.error(t("toast.moveFailed")); }
}
function cancelTransfer() {
  if (!moveProgress.value?.finishing) moveAbort?.abort();
}
function cancelMove() {
  moveTarget.value = null;
  bulkMoving.value = false;
  bulkMoveSelection.value = [];
}
function onCtx(e: MouseEvent, entry: Entry) {
  ctxTarget.value = entry;
  ctxMenu.value?.show(e);
}
async function deleteFolder(id: string, name: string) {
  if (await confirm.confirm({ message: t("drive.deleteFolder", { name }) + mountNotice([id]), danger: true, confirmText: t("common.delete") })) {
    try { await folders.deleteFolder(id); toast.success(t("toast.deleted")); }
    catch (e) { toast.error((e as Error).message); }
  }
}
const menuHandlers: MenuHandlers = {
  openFolder: navigate,
  openFile,
  download,
  share,
  renameFolder,
  renameFile,
  moveFolder,
  moveFile,
  deleteFolder,
  deleteFile: removeFile,
};
const ctxItems = computed(() => (ctxTarget.value ? menuFor(ctxTarget.value, menuHandlers) : []));

const crumbs = computed(() => [
  { id: null as string | null, label: t("drive.myFiles") },
  ...folders.breadcrumbs.map((b: { id: string; name: string }) => ({ id: b.id as string | null, label: b.name })),
]);
const showPrev = computed(() => folders.page > 0);
const showNext = computed(() => folders.page < folders.totalPages - 1);
const gallery = computed(() => folders.effectiveMode === "photos");
const title = computed(() => folders.breadcrumbs.at(-1)?.name ?? t("drive.myFiles"));
const savingMode = ref(false);

watch(() => folders.currentFolderId, () => {
  files.closePreview();
  selection.value = [];
});

async function changeFolderMode(event: Event) {
  const id = folders.currentFolderId;
  if (!id || savingMode.value) return;
  const select = event.target as HTMLSelectElement;
  const next = select.value as FolderMode;
  savingMode.value = true;
  try {
    await folders.setFolderMode(id, next);
  } catch (error) {
    toast.error(t(error instanceof FolderModeUnsupportedError ? "gallery.upgradeServer" : "gallery.saveFailed"));
  } finally {
    // A failed save or navigation must leave the control showing the stored value.
    select.value = folders.currentMode;
    savingMode.value = false;
  }
}

const queueUploads = computed(() =>
  files.activeUploads.map((u) => ({ fileId: u.fileId, name: u.file.name, progress: u.progress, phase: u.phase })),
);
</script>

<template>
  <div class="min-h-screen bg-bg">
    <AppHeader :username="auth.username ?? t('common.me')" active="drive" :show-upload="!openingDrive" @upload="pickFile" />
    <UploadDropzone class="mx-auto w-full max-w-7xl px-4 py-6 md:px-6" @files="onFilesChosen">
      <div class="drive-heading flex-wrap">
        <span class="folder-emblem shrink-0" aria-hidden="true">
          <component :is="gallery ? Images : Folder" class="h-6 w-6" />
        </span>
        <h1 class="min-w-0 flex-1 truncate" :title="title">{{ title }}</h1>
        <label v-if="folders.currentFolderId" class="flex items-center gap-2 text-sm font-medium tracking-normal text-fg-muted">
          {{ t("gallery.folderType") }}
          <select
            data-testid="folder-mode"
            class="rounded-lg border border-border bg-surface px-2 py-1.5 text-fg"
            :value="folders.currentMode"
            :disabled="savingMode"
            @change="changeFolderMode"
          >
            <option value="auto">{{ t("gallery.auto") }}</option>
            <option value="normal">{{ t("gallery.normal") }}</option>
            <option value="photos">{{ t("gallery.photos") }}</option>
          </select>
        </label>
      </div>
      <div class="drive-tools">
        <DfBreadcrumbs :items="crumbs" @navigate="navigate" />
        <DfInput v-model="folders.search" class="drive-search" :aria-label="t('drive.searchHere')" :placeholder="t('drive.searchHere')">
          <template #prefix><Search class="h-4 w-4 text-fg-muted" /></template>
        </DfInput>
        <div class="drive-actions">
          <DfButton variant="ghost" size="sm" data-testid="new-folder-btn" :disabled="openingDrive" @click="newFolder">
            <template #icon><FolderPlus class="h-4 w-4" /></template>{{ t("drive.newFolder") }}
          </DfButton>
          <DfButton variant="ghost" size="sm" data-testid="new-text-file-btn" :disabled="openingDrive" @click="newTextFile">
            <template #icon><FilePlus class="h-4 w-4" /></template>{{ t("drive.newTextFile") }}
          </DfButton>
          <div class="inline-flex items-stretch rounded-lg border border-border bg-surface text-xs font-semibold text-fg">
            <select v-model="folders.sortKey" :aria-label="t('drive.sortBy')" class="rounded-s-lg bg-transparent px-2 py-1.5">
              <option v-if="gallery" value="capturedAt">{{ t("drive.capturedAt") }}</option>
              <option value="createdAt">{{ t("drive.createdAt") }}</option>
              <option value="name">{{ t("drive.fileName") }}</option>
              <option value="size">{{ t("drive.size") }}</option>
              <option value="status">{{ t("drive.status") }}</option>
            </select>
            <button type="button" class="grid place-items-center rounded-e-lg border-s border-border px-2 hover:bg-bg"
              :aria-label="t(folders.sortDir === 'desc' ? 'drive.sortAscending' : 'drive.sortDescending')"
              :title="t(folders.sortDir === 'desc' ? 'drive.sortAscending' : 'drive.sortDescending')"
              @click="folders.sortDir = folders.sortDir === 'desc' ? 'asc' : 'desc'">
              <component :is="folders.sortDir === 'desc' ? ArrowDownWideNarrow : ArrowUpNarrowWide" class="size-4" aria-hidden="true" />
            </button>
          </div>
          <DfSegmented v-if="!gallery" v-model="view" :options="[
            { value: 'list', icon: List, ariaLabel: t('gallery.listView') },
            { value: 'grid', icon: LayoutGrid, ariaLabel: t('gallery.gridView') },
          ]" />
        </div>
      </div>

      <p v-if="mounts.loadError || mounts.unreadable" role="status" class="mt-4 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
        {{ mounts.loadError ? t("external.loadFailed") : t("external.unreadable", { n: mounts.unreadable }) }}
        <DfButton size="sm" variant="subtle" @click="mounts.refresh()">{{ t("external.retry") }}</DfButton>
      </p>
      <p v-if="files.error || folders.error" class="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
        {{ files.error || folders.error }}
      </p>

      <p v-if="!openingDrive && files.unplacedFileCount" role="status" class="mt-4 text-sm text-fg-muted">
        {{ t("drive.unreadableLocations", { n: files.unplacedFileCount }) }}
      </p>

      <div class="mt-4">
        <div v-if="openingDrive || (files.loading && !folders.paginatedView.length)"
          role="status" class="flex items-center justify-center gap-2 py-14 text-sm text-fg-muted">
          <DfSpinner class="size-4 text-brand" />
          {{ t("common.loading") }}
        </div>
        <FileList v-else
          :entries="folders.paginatedView"
          :display-names="files.displayNames"
          :display-created-at="files.displayCreatedAt"
          :display-captured-at="files.displayCapturedAt"
          :view="gallery ? 'gallery' : view"
          :selection="selection"
          :sort-key="folders.sortKey"
          :sort-dir="folders.sortDir"
          @open-folder="navigate"
          @open-file="openFile"
          @download="download"
          @share="share"
          @rename-folder="renameFolder"
          @rename-file="renameFile"
          @move-folder="moveFolder"
          @move-file="moveFile"
          @delete-folder="deleteFolder"
          @delete-file="removeFile"
          @update:selection="(s: string[]) => (selection = s)"
          @update:sort-key="(k: SortKey) => (folders.sortKey = k)"
          @update:sort-dir="(d: 'asc' | 'desc') => (folders.sortDir = d)"
          @contextmenu="onCtx"
        />
      </div>

      <div v-if="selection.length" data-testid="bulk-action-bar" class="sticky bottom-4 z-10 mx-auto mt-4 flex w-fit items-center gap-2 rounded-full border border-border bg-surface px-4 py-2 shadow-lg">
        <span class="text-sm text-fg-muted">{{ t("drive.selected", { n: selection.length }) }}</span>
        <DfButton variant="ghost" size="sm" data-testid="bulk-move-btn" @click="bulkMove">{{ t("drive.move") }}</DfButton>
        <DfButton v-if="!includesMountRoot" variant="danger" size="sm" data-testid="bulk-delete-btn" @click="bulkDelete">{{ t("common.delete") }}</DfButton>
      </div>

      <nav v-if="!openingDrive && folders.totalPages > 1" class="mt-6 flex items-center gap-3">
        <DfButton variant="ghost" size="sm" data-testid="page-prev" :disabled="!showPrev" @click="folders.setPage(folders.page - 1)">{{ t("drive.prev") }}</DfButton>
        <span class="text-sm text-fg-muted">{{ t("drive.page", { cur: folders.page + 1, total: folders.totalPages }) }}</span>
        <DfButton variant="ghost" size="sm" data-testid="page-next" :disabled="!showNext" @click="folders.setPage(folders.page + 1)">{{ t("drive.next") }}</DfButton>
      </nav>

      <input ref="fileInput" type="file" multiple class="hidden" @change="onFileChosen" />
    </UploadDropzone>

    <UploadQueueDrawer :uploads="queueUploads" @cancel="(id) => files.cancelUpload(id)" />
    <DownloadQueueDrawer :downloads="files.activeDownloads" @cancel="(id) => files.cancelDownload(id)" />

    <FilePreviewModal
      v-if="files.preview"
      :kind="files.preview.kind"
      :url="files.preview.url"
      :preview-blob="files.preview.previewBlob"
      :name="files.preview.name"
      :player="files.preview.player"
      :can-previous="photoIndex > 0"
      :can-next="photoIndex >= 0 && photoIndex < photos.length - 1"
      :navigating="files.previewLoading"
      :navigation-error="files.previewError"
      @navigate="navigatePhoto"
      :on-save="files.preview.kind === 'text' ? saveExistingText : null"
      @close="closePreview"
      @error="(m: string) => (files.error = m)"
    />
    <FilePreviewModal
      v-if="newTextFileName !== null"
      kind="text"
      url=""
      :name="newTextFileName"
      :start-editing="true"
      :on-save="saveNewText"
      @close="newTextFileName = null"
    />
    <MovePickerModal
      :open="moveTarget !== null || bulkMoving"
      :exclude-ids="moveExcludeIds"
      :local-only="localMoveOnly"
      @pick="onMovePicked"
      @cancel="cancelMove"
    />
    <DfModal :open="!!moveProgress" :title="t('drive.move')" size="sm" @close="cancelTransfer">
      <div v-if="moveProgress" role="status" class="space-y-3 text-sm">
        <div class="flex items-center gap-2">
          <DfSpinner class="size-4 text-brand" />
          {{ moveProgress.finishing ? t("drive.moveFinishing") : moveProgress.count
            ? t("drive.moveVerifying", { i: moveProgress.index, n: moveProgress.count }) : t("common.loading") }}
        </div>
        <template v-if="moveProgress.name">
          <p class="truncate text-fg-muted">{{ moveProgress.name }}</p>
          <progress class="h-1.5 w-full accent-brand" max="1" :value="moveProgress.ratio" />
        </template>
        <div v-if="!moveProgress.finishing" class="flex justify-end">
          <DfButton size="sm" variant="ghost" @click="cancelTransfer">{{ t("common.cancel") }}</DfButton>
        </div>
      </div>
    </DfModal>
    <ShareDialog v-if="shareTarget" :file="shareTarget" @close="shareTarget = null" />
    <DfContextMenu ref="ctxMenu" :items="ctxItems" />
  </div>
</template>
