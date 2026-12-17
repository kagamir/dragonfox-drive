<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Database, File as FileIcon, Folder, FolderPlus } from "lucide-vue-next";
import AppHeader from "@/components/AppHeader.vue";
import DfBreadcrumbs from "@/components/ui/DfBreadcrumbs.vue";
import DfModal from "@/components/ui/DfModal.vue";
import DfButton from "@/components/ui/DfButton.vue";
import { trackSession } from "@/api/client";
import { useAuthStore } from "@/stores/auth";
import { useExternalLibraries } from "@/composables/useExternalLibraries";
import { useConfirm } from "@/composables/useConfirm";
import { usePrompt } from "@/composables/usePrompt";
import { newContentId } from "@/crypto/file";
import { useToast } from "@/composables/useToast";
import { publishUpload } from "@/external/publish";
import { validFolderName, type ExternalFile, type ExternalFolder, type ExternalLibrary } from "@/external/catalog";
import { uploadFile, downloadFile, deleteFileObjects } from "@/external/files";

const props = defineProps<{ id?: string }>();
const auth = useAuthStore();
const { t, locale } = useI18n();
const toast = useToast();
const confirm = useConfirm();
const prompt = usePrompt();
const { libraries, loading, loadError, unreadable, refresh, latest, save, explain } = useExternalLibraries();
const selected = computed(() => libraries.value.find(row => row.id === props.id));
const parentId = ref<string>();
const moving = ref<ExternalFile>();
const destination = ref<string>();
const byId = computed(() => new Map(selected.value?.folders?.map(folder => [folder.id, folder])));
const occupied = computed(() => new Set([...(selected.value?.files ?? []), ...byId.value.values()].map(item => item.parentId)));
const folders = computed(() => subfolders(parentId.value));
const files = computed(() => (selected.value?.files ?? []).filter(f => f.parentId === parentId.value)
  .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
const number = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }));
const input = ref<HTMLInputElement>();
const operation = ref("");
const progress = ref<number | null>(null);
const error = ref("");
let controller: AbortController | undefined;

watch(() => props.id, () => {
  error.value = "";
  parentId.value = undefined;
  moving.value = undefined;
  controller?.abort();
});
watch(byId, folders => {
  if (parentId.value && !folders.has(parentId.value)) parentId.value = undefined;
});
onScopeDispose(() => controller?.abort());

function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const index = bytes > 0 ? Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))) : 0;
  return `${number.value.format(bytes / 1024 ** index)} ${units[index]}`;
}

async function run(action: (library: ExternalLibrary, signal: AbortSignal, check: () => void) => Promise<void>) {
  const library = selected.value;
  if (controller || !library) return;
  controller = new AbortController();
  const { signal } = controller;
  const sameSession = trackSession();
  function check() {
    if (signal.aborted || !sameSession()) throw new DOMException("Cancelled", "AbortError");
  }
  error.value = "";
  try {
    await action(library, signal, check);
  } catch (e) {
    if (!signal.aborted && sameSession()) {
      error.value = explain(e);
      await refresh();
    }
  } finally {
    controller = undefined;
    operation.value = "";
    progress.value = null;
  }
}

function subfolders(id?: string) {
  return (selected.value?.folders ?? []).filter(folder => folder.parentId === id)
    .sort((a, b) => a.name.localeCompare(b.name, locale.value));
}

function breadcrumbs(id?: string) {
  const items: { id: string | null; label: string }[] = [];
  while (id) {
    const folder = byId.value.get(id);
    if (!folder) break;
    items.push({ id, label: folder.name });
    id = folder.parentId;
  }
  items.push({ id: null, label: t("drive.root") });
  return items.reverse();
}

async function editFolder(folder?: ExternalFolder) {
  const source = selected.value;
  const name = await prompt.prompt({
    title: t(folder ? "drive.renameTitle" : "drive.createFolderTitle"), message: t("drive.folderName"),
    initial: folder?.name, confirmText: t(folder ? "common.save" : "drive.create"),
  });
  if (!name || name === folder?.name || source !== selected.value) return;
  if (!validFolderName(name) || folders.value.some(f => f.name === name)) {
    error.value = t("external.invalidFolder");
    return;
  }
  await run(async library => {
    operation.value = t("common.loading");
    const existing = library.folders ?? [];
    const updated = folder ? existing.map(f => f.id === folder.id ? { ...f, name } : f)
      : [...existing, { id: newContentId(), name, parentId: parentId.value }];
    await save({ ...library, folders: updated });
    toast.success(t(folder ? "toast.renamed" : "toast.created"));
  });
}

async function removeFolder(folder: ExternalFolder) {
  const source = selected.value;
  if (occupied.value.has(folder.id) || !await confirm.confirm({
    message: t("external.deleteFolder", { name: folder.name }), danger: true, confirmText: t("common.delete"),
  }) || source !== selected.value) return;
  await run(async library => {
    operation.value = t("external.removing", { name: folder.name });
    await save({ ...library, folders: library.folders?.filter(f => f.id !== folder.id) });
    toast.success(t("toast.deleted"));
  });
}

async function moveFile() {
  const entry = moving.value;
  const target = destination.value;
  moving.value = undefined;
  if (!entry || target === entry.parentId) return;
  await run(async library => {
    operation.value = t("common.loading");
    await save({ ...library, files: library.files.map(f => f.id === entry.id ? { ...f, parentId: target } : f) });
    toast.success(t("toast.moved"));
  });
}

async function upload(event: Event) {
  const picker = event.target as HTMLInputElement;
  const picked = Array.from(picker.files ?? []);
  const folderId = parentId.value;
  picker.value = "";
  await run(async (library, signal, check) => {
    const sameSession = trackSession();
    for (const file of picked) {
      check();
      operation.value = t("external.uploading", { name: file.name });
      progress.value = 0;
      const entry = await uploadFile(library, file, signal, value => { progress.value = value; }, folderId);
      library = await publishUpload(library, entry, { save, latest, check, sameSession });
    }
    check();
    if (picked.length) toast.success(t("toast.uploaded"));
  });
}

async function download(entry: ExternalFile) {
  await run(async (library, signal, check) => {
    operation.value = t("external.downloading", { name: entry.name });
    progress.value = 0;
    const data = await downloadFile(library, entry, signal, value => { progress.value = value; });
    check();
    const url = URL.createObjectURL(data);
    const link = document.createElement("a");
    link.href = url;
    link.download = entry.name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

async function remove(entry: ExternalFile) {
  const id = selected.value?.id;
  if (!entry.deleting && !await confirm.confirm({
    message: t("drive.deleteFile", { name: entry.name }), danger: true, confirmText: t("common.delete"),
  })) return;
  if (id !== selected.value?.id) return;
  await run(async (library, signal, check) => {
    operation.value = t("external.removing", { name: entry.name });
    // Persist intent before touching remote objects. Another device can finish
    // this operation if the connection drops between chunk deletions.
    if (!entry.deleting) {
      library = await save({ ...library, files: library.files.map(f => f.id === entry.id ? { ...f, deleting: true } : f) });
    }
    check();
    await deleteFileObjects(library, entry, signal);
    check();
    await save({ ...library, files: library.files.filter(f => f.id !== entry.id) });
    toast.success(t("toast.deleted"));
  });
}
</script>

<template>
  <div class="min-h-screen bg-bg">
    <AppHeader :username="auth.username ?? t('common.me')" active="external" />
    <main class="mx-auto w-full max-w-4xl px-4 py-6 md:px-6">
      <RouterLink v-if="id" :to="{ name: 'external', params: { id: '' } }" class="text-sm text-brand hover:underline">← {{ t("external.title") }}</RouterLink>
      <div class="my-4 flex flex-wrap items-center gap-2">
        <h1 class="min-w-0 flex-1 break-words text-xl font-bold text-fg">{{ selected?.config.name ?? t("external.title") }}</h1>
        <DfButton size="sm" variant="ghost" :disabled="loading || !!operation" @click="refresh">{{ t("external.refresh") }}</DfButton>
        <DfButton v-if="selected" size="sm" variant="ghost" :disabled="loading || !!operation" @click="editFolder()">
          <FolderPlus class="size-4" aria-hidden="true" />{{ t("drive.newFolder") }}
        </DfButton>
        <DfButton v-if="selected" size="sm" :disabled="loading || !!operation" @click="input?.click()">{{ t("drive.upload") }}</DfButton>
        <RouterLink v-else :to="{ name: 'settings', query: { tab: 'libraries' } }" class="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-hover hover:no-underline">{{ t("external.manage") }}</RouterLink>
      </div>
      <input ref="input" type="file" multiple hidden @change="upload" />
      <p v-if="error" role="alert" class="mb-3 rounded-lg border border-danger p-3 text-sm text-danger">{{ error }}</p>
      <p v-if="loading" role="status" class="text-sm text-fg-muted">{{ t("common.loading") }}</p>
      <p v-else-if="loadError" role="alert" class="text-sm text-danger">{{ t("external.loadFailed") }}</p>
      <template v-else>
        <p v-if="unreadable" role="alert" class="mb-3 text-sm text-danger">{{ t("external.unreadable", { n: unreadable }) }}</p>
        <template v-if="selected">
          <p class="mb-4 text-sm text-fg-muted">{{ selected.config.protocol === "s3" ? "S3" : "WebDAV" }} · {{ t("external." + selected.config.mode) }}</p>
          <DfBreadcrumbs v-if="byId.size" :items="breadcrumbs(parentId)" class="mb-3 flex-wrap break-all"
            @navigate="id => { if (!operation) parentId = id ?? undefined; }" />
          <div v-if="operation" role="status" class="mb-4 flex flex-wrap items-center gap-3 text-sm text-fg">
            <span class="break-all">{{ operation }}</span>
            <progress v-if="progress !== null" :value="progress" max="1" class="h-2 accent-brand" />
          </div>
          <div class="rounded-xl border border-border bg-surface">
            <p v-if="!files.length && !folders.length" class="p-6 text-sm text-fg-muted">{{ t(parentId ? "drive.empty" : "external.noFiles") }}</p>
            <ul v-else class="divide-y divide-border">
              <li v-for="folder in folders" :key="folder.id" class="flex flex-wrap items-center gap-2 px-4 py-3">
                <button class="flex min-w-28 flex-1 items-center gap-2 break-all text-left font-medium text-fg hover:text-brand"
                  :disabled="!!operation" @click="parentId = folder.id">
                  <Folder class="size-5 shrink-0 text-brand" aria-hidden="true" />{{ folder.name }}
                </button>
                <DfButton variant="ghost" size="sm" :disabled="!!operation" @click="editFolder(folder)">{{ t("drive.rename") }}</DfButton>
                <DfButton variant="subtle" size="sm" :disabled="!!operation || occupied.has(folder.id)"
                  :title="occupied.has(folder.id) ? t('external.notEmpty') : undefined" @click="removeFolder(folder)">{{ t("common.delete") }}</DfButton>
              </li>
              <li v-for="file in files" :key="file.id" class="flex flex-wrap items-center gap-2 px-4 py-3">
                <FileIcon class="size-5 shrink-0 text-fg-muted" aria-hidden="true" />
                <div class="min-w-28 flex-1">
                  <p class="break-all font-medium text-fg">{{ file.name }}</p>
                  <p class="text-xs text-fg-muted">{{ size(file.size) }}<span v-if="file.deleting"> · {{ t("external.pendingDelete") }}</span></p>
                </div>
                <DfButton v-if="!file.deleting && byId.size" variant="ghost" size="sm" :disabled="!!operation"
                  @click="moving = file; destination = parentId">{{ t("drive.move") }}</DfButton>
                <DfButton v-if="!file.deleting" variant="ghost" size="sm" :disabled="!!operation" @click="download(file)">{{ t("share.download") }}</DfButton>
                <DfButton variant="subtle" size="sm" :disabled="!!operation" @click="remove(file)">{{ file.deleting ? t("external.finishDelete") : t("common.delete") }}</DfButton>
              </li>
            </ul>
          </div>
        </template>
        <p v-else-if="id" class="text-sm text-fg-muted">{{ t("external.missing") }}</p>
        <ul v-else-if="libraries.length" class="grid gap-3 sm:grid-cols-2">
          <li v-for="library in libraries" :key="library.id">
            <RouterLink :to="{ name: 'external', params: { id: library.id } }" class="flex items-center gap-3 rounded-xl border border-border bg-surface p-4 hover:border-brand">
              <Database class="size-5 shrink-0 text-brand" aria-hidden="true" />
              <div class="min-w-0">
                <p class="break-words font-semibold text-fg">{{ library.config.name }}</p>
                <p class="text-xs text-fg-muted">{{ library.config.protocol === "s3" ? "S3" : "WebDAV" }} · {{ t("external." + library.config.mode) }}</p>
              </div>
            </RouterLink>
          </li>
        </ul>
        <p v-else-if="!unreadable" class="rounded-xl border border-border bg-surface p-5 text-sm text-fg-muted">{{ t("external.noLibraries") }}</p>
      </template>
      <DfModal v-if="moving" :open="true" :title="t('drive.moveTo')" @close="moving = undefined">
        <p class="mb-3 break-all text-sm text-fg-muted">{{ moving.name }}</p>
        <DfBreadcrumbs :items="breadcrumbs(destination)" class="flex-wrap break-all" @navigate="id => destination = id ?? undefined" />
        <div class="my-4 grid gap-1">
          <button v-for="folder in subfolders(destination)" :key="folder.id" @click="destination = folder.id"
            class="flex items-center gap-2 break-all rounded-lg p-2 text-left text-sm text-fg hover:bg-bg">
            <Folder class="size-4 shrink-0 text-brand" aria-hidden="true" />{{ folder.name }}
          </button>
        </div>
        <div class="flex justify-end gap-2">
          <DfButton size="sm" variant="ghost" @click="moving = undefined">{{ t("common.cancel") }}</DfButton>
          <DfButton size="sm" :disabled="destination === parentId" @click="moveFile">{{ t("drive.move") }}</DfButton>
        </div>
      </DfModal>
    </main>
  </div>
</template>
