<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { CircleCheck, PlugZap } from "lucide-vue-next";
import { trackSession } from "@/api/client";
import { useConfirm } from "@/composables/useConfirm";
import { useToast } from "@/composables/useToast";
import { useExternalLibraries } from "@/composables/useExternalLibraries";
import { removeLibrary, type ExternalConfig, type ExternalLibrary } from "@/external/catalog";
import { testConnection, validateConfig, validateConnection } from "@/external/transport";
import { defaultPolicy, hasValidSizes, isRangeTooNarrow } from "@/storage/decoration";
import DecorationControls from "./DecorationControls.vue";
import DfButton from "@/components/ui/DfButton.vue";
import DfCard from "@/components/ui/DfCard.vue";
import DfModal from "@/components/ui/DfModal.vue";

const { t } = useI18n();
const confirm = useConfirm();
const toast = useToast();
const { libraries, loading, loadError, unreadable, refresh, save, explain } = useExternalLibraries();
const initial = shallowRef<ExternalLibrary>();
const form = ref<ExternalConfig>();
const decoration = ref(defaultPolicy());
const valid = computed(() => hasValidSizes(decoration.value) && !isRangeTooNarrow(decoration.value));
const error = ref("");
const action = ref<"testing" | "saving" | "removing">();
const busy = computed(() => !!action.value);
const result = ref<"passed" | "failed">();
let controller: AbortController | undefined;
onScopeDispose(() => controller?.abort());

function hasEntries(library?: ExternalLibrary) {
  return Boolean(library?.files.length || library?.folders?.length);
}
const targetLocked = computed(() => hasEntries(initial.value));

function edit(library?: ExternalLibrary) {
  initial.value = library;
  decoration.value = { ...defaultPolicy(), ...library?.config.decoration };
  form.value = library ? { ...library.config } : {
    name: "", protocol: "webdav", mode: "direct", endpoint: "", region: "us-east-1",
  };
  error.value = "";
}

function reset() {
  form.value = undefined;
  initial.value = undefined;
  result.value = undefined;
  error.value = "";
}

function close() {
  if (!busy.value) reset();
}

// Display names and size distribution parameters don't affect the test object.
function sameConnection(a: ExternalConfig, b: ExternalConfig) {
  const keys: (keyof ExternalConfig)[] = a.protocol === "webdav"
    ? ["username", "password"] : ["bucket", "region", "prefix", "accessKeyId", "secretAccessKey"];
  return a.protocol === b.protocol && a.mode === b.mode && a.endpoint === b.endpoint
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
    // Leave untouched libraries readable by clients using the original catalog.
    decoration: policy.shape || policy.carrier !== "raw" ? { ...policy } : undefined,
  };
  return draft.protocol === "webdav"
    ? { ...common, protocol: "webdav", username: draft.username, password: draft.password }
    : { ...common, protocol: "s3", bucket: draft.bucket?.trim(), prefix: draft.prefix?.trim(),
        region: draft.region?.trim() || "us-east-1", accessKeyId: draft.accessKeyId?.trim(), secretAccessKey: draft.secretAccessKey };
});

watch(configDraft, (next, previous) => {
  if (!next || !previous || !sameConnection(previous, next)) result.value = undefined;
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
    if (!saveAfterTest || result.value === "failed" || (!unchanged && result.value !== "passed")) {
      action.value = "testing";
      result.value = undefined;
      await testConnection(config, signal);
      if (signal.aborted || !sameSession()) return;
      result.value = "passed";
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
    if (action.value === "testing") result.value = "failed";
    else await refresh();
  } finally {
    action.value = undefined;
    controller = undefined;
  }
}

async function disconnect(library: ExternalLibrary) {
  if (busy.value || hasEntries(library)) return;
  if (!await confirm.confirm({ message: t("external.removeConfirm", { name: library.config.name }),
      danger: true, confirmText: t("external.remove") })) return;
  action.value = "removing";
  try {
    await removeLibrary(library);
    toast.success(t("toast.deleted"));
  } catch (e) {
    toast.error(explain(e));
  } finally {
    await refresh();
    action.value = undefined;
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
            <RouterLink :to="{ name: 'external', params: { id: library.id } }" class="break-words font-medium text-brand hover:underline">{{ library.config.name }}</RouterLink>
            <p class="text-xs text-fg-muted">{{ library.config.protocol === "s3" ? "S3" : "WebDAV" }} · {{ t("external." + library.config.mode) }}</p>
          </div>
          <DfButton size="sm" variant="ghost" :disabled="busy" @click="edit(library)">{{ t("drive.edit") }}</DfButton>
          <DfButton size="sm" variant="subtle" :disabled="busy || hasEntries(library)" :title="hasEntries(library) ? t('external.targetLocked') : undefined" @click="disconnect(library)">{{ t("external.remove") }}</DfButton>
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
            <select v-model="form.protocol" :disabled="targetLocked"><option value="webdav">WebDAV</option><option value="s3">S3</option></select>
          </label>
          <label>{{ t("external.mode") }}
            <select v-model="form.mode"><option value="direct">{{ t("external.direct") }}</option><option value="relay">{{ t("external.relay") }}</option></select>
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
        <section class="grid min-w-0 gap-3 border-t border-border pt-3">
          <h3 class="font-semibold text-fg">{{ t("decoration.title") }}</h3>
          <p class="text-xs text-fg-muted">{{ t("decoration.externalHint") }}</p>
          <DecorationControls v-model="decoration" external />
        </section>
      </fieldset>
      <div class="grid min-w-0 gap-3 border-t border-border pt-3">
        <p v-if="error" role="alert" class="break-words text-sm text-danger">{{ error }}</p>
        <div v-else role="status" class="flex items-center gap-2 text-sm" :class="result === 'passed' ? 'text-success' : 'text-fg-muted'">
          <CircleCheck v-if="result === 'passed'" class="size-4 shrink-0" aria-hidden="true" />
          {{ t(action === "testing" ? "external.testing" : result === "passed" ? "external.testPassed" : "external.testHint") }}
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
