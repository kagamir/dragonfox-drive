<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { CircleCheck, PlugZap } from "lucide-vue-next";
import { trackSession } from "@/api/client";
import { useConfirm } from "@/composables/useConfirm";
import { useToast } from "@/composables/useToast";
import { useExternalLibraries } from "@/composables/useExternalLibraries";
import { useFoldersStore } from "@/stores/folders";
import { removeLibrary, setDisconnected, type ExternalConfig, type ExternalLibrary } from "@/external/catalog";
import { testConnection, validateConfig, validateConnection } from "@/external/transport";
import { defaultPolicy, hasValidSizes, isRangeTooNarrow } from "@/storage/decoration";
import DecorationControls from "./DecorationControls.vue";
import DfBadge from "@/components/ui/DfBadge.vue";
import DfButton from "@/components/ui/DfButton.vue";
import DfCard from "@/components/ui/DfCard.vue";
import DfModal from "@/components/ui/DfModal.vue";

const { t } = useI18n();
const confirm = useConfirm();
const toast = useToast();
const local = useFoldersStore();
onMounted(() => local.loadTree());
const { libraries, loading, loadError, unreadable, refresh, save, explain, notify } = useExternalLibraries();
const initial = shallowRef<ExternalLibrary>();
const form = ref<ExternalConfig>();
const decoration = ref(defaultPolicy());
const valid = computed(() => hasValidSizes(decoration.value) && !isRangeTooNarrow(decoration.value));
const error = ref("");
const action = ref<"testing" | "saving">();
type LibraryAction = "disconnect" | "connect" | "delete";
const pending = ref<{ id: string; operation: LibraryAction }>();
const busy = computed(() => !!action.value || !!pending.value);
const tested = ref(false);
let controller: AbortController | undefined;
let active = true;
onScopeDispose(() => { active = false; controller?.abort(); });

function hasEntries(library?: ExternalLibrary) {
  return Boolean(library?.files.length || library?.folders?.length);
}
const targetLocked = computed(() => hasEntries(initial.value));

// Save the parent ID so that a local rename or move keeps the mount in place.
// Walk from the root only. Other mounts are never valid destinations.
const mountPaths = computed(() => {
  const children = new Map<string | null, typeof local.folders>();
  for (const folder of local.folders) {
    const siblings = children.get(folder.parentId) ?? [];
    siblings.push(folder);
    children.set(folder.parentId, siblings);
  }
  const paths = new Map<string, string>();
  const queue: (string | null)[] = [null];
  for (const parent of queue) {
    const path = parent ? paths.get(parent) : t("drive.myFiles");
    for (const folder of children.get(parent) ?? []) {
      if (paths.has(folder.id)) continue;
      paths.set(folder.id, `${path} / ${folder.name}`);
      queue.push(folder.id);
    }
  }
  return paths;
});
const mountOptions = computed(() => [...mountPaths.value].sort((a, b) => a[1].localeCompare(b[1])));
const mountMissing = computed(() => form.value?.mountParentId && !mountPaths.value.has(form.value.mountParentId));

function edit(library?: ExternalLibrary) {
  initial.value = library;
  decoration.value = { ...defaultPolicy(), ...library?.config.decoration };
  form.value = library ? { mountParentId: "", ...library.config } : {
    name: "", protocol: "webdav", mode: "direct", endpoint: "", region: "us-east-1", mountParentId: "",
  };
  error.value = "";
}

function reset() {
  form.value = undefined;
  initial.value = undefined;
  tested.value = false;
  error.value = "";
}

function close() {
  if (!busy.value) reset();
}

// The mount and display name live in the encrypted catalog, independent of the provider.
function sameConnection(a: ExternalConfig, b: ExternalConfig) {
  const keys: (keyof ExternalConfig)[] = a.protocol === "webdav"
    ? ["username", "password"] : ["bucket", "prefix", "accessKeyId", "secretAccessKey"];
  return a.protocol === b.protocol && a.mode === b.mode && a.endpoint === b.endpoint
    && (a.protocol !== "s3" || (a.region || "us-east-1") === (b.region || "us-east-1"))
    && (a.decoration?.carrier ?? "raw") === (b.decoration?.carrier ?? "raw")
    && (a.decoration?.dense ?? false) === (b.decoration?.dense ?? false)
    && keys.every(key => (a[key] ?? "") === (b[key] ?? ""));
}

const configDraft = computed<ExternalConfig | undefined>(() => {
  const draft = form.value;
  if (!draft) return;
  const policy = decoration.value;
  const common = {
    name: draft.name.trim(), endpoint: draft.endpoint.trim(), mode: draft.mode,
    ...(draft.mountParentId && { mountParentId: draft.mountParentId }),
    ...(draft.viewMode && { viewMode: draft.viewMode }),
    decoration: policy.flat || policy.shape || policy.carrier !== "raw" ? { ...policy } : undefined,
  };
  return draft.protocol === "webdav"
    ? { ...common, protocol: "webdav", username: draft.username, password: draft.password }
    : { ...common, protocol: "s3", bucket: draft.bucket?.trim(), prefix: draft.prefix?.trim(),
        region: draft.region?.trim() || "us-east-1", accessKeyId: draft.accessKeyId?.trim(), secretAccessKey: draft.secretAccessKey };
});

watch(configDraft, (next, previous) => {
  if (!next || !previous || !sameConnection(previous, next)) tested.value = false;
  error.value = "";
});

async function submit(saveAfterTest: boolean) {
  const config = configDraft.value;
  if (busy.value || !config || !valid.value) return;
  try {
    if (saveAfterTest) validateConfig(config);
    else validateConnection(config);
  } catch {
    error.value = t("external.invalidConfig");
    return;
  }
  error.value = "";
  const sameSession = trackSession();
  controller = new AbortController();
  const { signal } = controller;
  try {
    const unchanged = initial.value?.revision && sameConnection(initial.value.config, config);
    if (!saveAfterTest || (!unchanged && !tested.value)) {
      action.value = "testing";
      tested.value = false;
      await testConnection(config, signal);
      if (signal.aborted || !sameSession()) return;
      tested.value = true;
    }
    if (!saveAfterTest) return;
    action.value = "saving";
    // Reuse the ID if a catalog write committed but its response was lost.
    initial.value ??= { id: crypto.randomUUID(), revision: 0, files: [], config };
    await save({ ...initial.value, config });
    if (signal.aborted || !sameSession()) return;
    reset();
    toast.success(t("toast.saved"));
  } catch (e) {
    if (signal.aborted || !sameSession()) return;
    error.value = explain(e);
    if (action.value === "saving") await refresh();
  } finally {
    action.value = undefined;
    controller = undefined;
  }
}

async function manage(library: ExternalLibrary, operation: LibraryAction) {
  if (busy.value) return;
  const sameSession = trackSession();
  const name = library.config.name;
  if (operation === "delete") {
    if (!await confirm.confirm({
      title: t("external.deleteTitle", { name }), message: t("external.deleteConfirm"),
      danger: true, confirmText: t("external.deleteIndex"),
    })) return;
  } else if (operation === "disconnect") {
    if (!await confirm.confirm({
      message: t("external.disconnectConfirm", { name }), confirmText: t("external.disconnect"),
    })) return;
  }
  if (!active || !sameSession()) return;
  pending.value = { id: library.id, operation };
  try {
    if (operation === "delete") await removeLibrary(library);
    else await setDisconnected(library, operation === "disconnect");
    if (!active || !sameSession()) return;
    toast.success(t(operation === "delete" ? "external.deleted" :
      operation === "disconnect" ? "external.disconnected" : "external.reconnected"));
  } catch (e) {
    if (active && sameSession()) toast.error(explain(e));
  } finally {
    // A lost acknowledgement can still mean the server committed.
    if (active && sameSession()) {
      notify();
      await refresh();
    }
    pending.value = undefined;
  }
}
</script>

<template>
  <DfCard>
    <template #header>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2>{{ t("external.title") }}</h2>
        <DfButton size="sm" :disabled="loading || loadError || busy" @click="edit()">{{ t("external.add") }}</DfButton>
      </div>
    </template>
    <p class="mb-3 text-sm text-fg-muted">{{ t("external.syncHint") }}</p>
    <p v-if="loading" class="text-sm text-fg-muted">{{ t("common.loading") }}</p>
    <div v-else-if="loadError" role="alert" class="flex items-center gap-3 text-sm text-danger">
      {{ t("external.loadFailed") }}
      <DfButton variant="ghost" size="sm" @click="refresh">{{ t("external.retry") }}</DfButton>
    </div>
    <template v-else>
      <p v-if="unreadable" role="alert" class="mb-2 text-sm text-danger">{{ t("external.unreadable", { n: unreadable }) }}</p>
      <p v-if="!libraries.length && !unreadable" class="text-sm text-fg-muted">{{ t("external.noLibraries") }}</p>
      <ul class="divide-y divide-border">
        <li v-for="library in libraries" :key="library.id" class="flex flex-wrap items-center gap-2 py-3">
          <div class="min-w-40 flex-1">
            <div v-if="library.disconnected" class="flex flex-wrap items-center gap-2">
              <span class="min-w-0 break-words font-medium text-fg">{{ library.config.name }}</span>
              <DfBadge>{{ t("external.disconnected") }}</DfBadge>
            </div>
            <RouterLink v-else :to="{ name: 'drive', query: { mount: library.id } }" class="break-words font-medium text-brand hover:underline">{{ library.config.name }}</RouterLink>
            <p v-if="!library.disconnected && !local.loading && !local.error" class="break-words text-xs text-fg-muted">
              {{ mountPaths.get(library.config.mountParentId ?? '') ?? t("drive.myFiles") }} / {{ library.config.name }}
            </p>
            <p class="text-xs text-fg-muted">{{ library.config.protocol === "s3" ? "S3" : "WebDAV" }} · {{ t("external." + library.config.mode) }}</p>
          </div>
          <div class="ms-auto flex items-center gap-2">
            <DfButton v-if="!library.disconnected" size="sm" variant="ghost" :disabled="busy" @click="edit(library)">{{ t("drive.edit") }}</DfButton>
            <DfButton size="sm" variant="ghost" :disabled="busy"
              :loading="pending?.id === library.id && pending.operation !== 'delete'"
              @click="manage(library, library.disconnected ? 'connect' : 'disconnect')">
              {{ t(library.disconnected ? "external.connect" : "external.disconnect") }}
            </DfButton>
            <DfButton size="sm" variant="subtle" :disabled="busy"
              :loading="pending?.id === library.id && pending.operation === 'delete'" @click="manage(library, 'delete')">
              <span class="text-danger">{{ t("common.delete") }}</span>
            </DfButton>
          </div>
        </li>
      </ul>
    </template>
  </DfCard>

  <DfModal size="lg" :open="!!form" :title="initial?.revision ? t('external.edit') : t('external.add')" @close="close">
    <form v-if="form" class="external-form grid gap-3" @submit.prevent="submit(true)">
      <fieldset :disabled="busy" class="grid min-w-0 gap-3">
        <label>{{ t("external.name") }}<input v-model="form.name" required maxlength="200" /></label>
        <div class="grid gap-3 sm:grid-cols-2">
          <label>{{ t("external.protocol") }}
            <select v-model="form.protocol" name="protocol" :disabled="targetLocked"><option value="webdav">WebDAV</option><option value="s3">S3</option></select>
          </label>
          <label>{{ t("external.mode") }}
            <select v-model="form.mode" name="mode"><option value="direct">{{ t("external.direct") }}</option><option value="relay">{{ t("external.relay") }}</option></select>
          </label>
        </div>
        <p class="text-xs text-fg-muted">{{ form.mode === "direct" ? t("external.directHint") : t("external.relayHint") }}</p>
        <p v-if="form.protocol === 'webdav' && form.mode === 'relay'" class="text-xs font-medium text-fg">{{ t("external.webdavRelay") }}</p>
        <label>{{ form.protocol === "webdav" ? t("external.webdavEndpoint") : t("external.s3Endpoint") }}
          <input v-model="form.endpoint" type="url" required placeholder="https://" :disabled="targetLocked" autocapitalize="none" spellcheck="false" />
        </label>
        <p v-if="targetLocked" class="text-xs text-fg-muted">{{ t("external.targetLocked") }}</p>
        <template v-if="form.protocol === 'webdav'">
          <label>{{ t("auth.username") }}<input v-model="form.username" autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
          <label>{{ t("auth.password") }}<input v-model="form.password" type="password" autocomplete="new-password" /></label>
        </template>
        <template v-else>
          <div class="grid gap-3 sm:grid-cols-2">
            <label>{{ t("external.bucket") }}<input v-model="form.bucket" required :disabled="targetLocked" autocapitalize="none" spellcheck="false" /></label>
            <label>{{ t("external.region") }}<input v-model="form.region" placeholder="us-east-1" autocapitalize="none" spellcheck="false" /></label>
          </div>
          <label>{{ t("external.prefix") }}<input v-model="form.prefix" :disabled="targetLocked" autocapitalize="none" spellcheck="false" /></label>
          <label>Access Key ID<input v-model="form.accessKeyId" required autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
          <label>Secret Access Key<input v-model="form.secretAccessKey" type="password" required autocomplete="new-password" /></label>
        </template>
        <div class="grid min-w-0 gap-1 border-t border-border pt-3">
          <label class="min-w-0">{{ t("external.mountParent") }}
            <select v-model="form.mountParentId" name="mountParentId" :disabled="local.loading || !!local.error">
              <option value="">{{ t("drive.myFiles") }} ({{ t("drive.root") }})</option>
              <option v-if="mountMissing" :value="form.mountParentId" disabled>
                {{ local.loading || local.error ? t("external.mountCurrent") : t("external.mountFallback") }}
              </option>
              <option v-for="[id, path] in mountOptions" :key="id" :value="id">{{ path }}</option>
            </select>
          </label>
          <div v-if="local.error" class="flex items-center gap-2 text-xs text-danger">
            {{ t("external.mountLoadFailed") }}
            <DfButton variant="ghost" size="sm" @click="local.loadTree()">{{ t("external.retry") }}</DfButton>
          </div>
          <p v-else-if="local.loading" class="text-xs text-fg-muted">{{ t("common.loading") }}</p>
          <p v-else class="text-xs text-fg-muted">{{ t("external.mountHint") }}</p>
        </div>
        <section class="grid min-w-0 gap-3 border-t border-border pt-3">
          <h3 class="font-semibold text-fg">{{ t("decoration.title") }}</h3>
          <p class="text-xs text-fg-muted">{{ t("decoration.externalHint") }}</p>
          <DecorationControls v-model="decoration" :external="form.protocol" />
        </section>
      </fieldset>
      <div class="grid min-w-0 gap-3 border-t border-border pt-3">
        <p v-if="error" role="alert" class="break-words text-sm text-danger">{{ error }}</p>
        <div v-else role="status" class="flex items-center gap-2 text-sm" :class="tested ? 'text-success' : 'text-fg-muted'">
          <CircleCheck v-if="tested" class="size-4 shrink-0" aria-hidden="true" />
          {{ t(action === "testing" ? "external.testing" : tested ? "external.testPassed" : "external.testHint") }}
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <DfButton variant="ghost" :disabled="busy || !valid" :loading="action === 'testing'" @click="submit(false)">
            <PlugZap v-if="action !== 'testing'" class="size-4" aria-hidden="true" />
            {{ t("external.testConnection") }}
          </DfButton>
          <div class="ml-auto flex gap-2">
            <DfButton variant="subtle" :disabled="busy" @click="close">{{ t("common.cancel") }}</DfButton>
            <DfButton type="submit" :disabled="busy || !valid" :loading="action === 'saving'">{{ t("common.save") }}</DfButton>
          </div>
        </div>
      </div>
    </form>
  </DfModal>
</template>

<style scoped>
.external-form label { display: grid; gap: .25rem; font-size: .875rem; color: var(--color-fg); }
.external-form input, .external-form select {
  width: 100%; min-width: 0; border: 1px solid var(--color-border); border-radius: .5rem;
  padding: .5rem .75rem; color: var(--color-fg); background: var(--color-surface);
}
.external-form :disabled { opacity: .65; }
</style>
