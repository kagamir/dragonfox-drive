<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { useConfirm } from "@/composables/useConfirm";
import { useToast } from "@/composables/useToast";
import { useExternalLibraries } from "@/composables/useExternalLibraries";
import { removeLibrary, type ExternalConfig, type ExternalLibrary } from "@/external/catalog";
import { validateConfig } from "@/external/transport";
import { defaultPolicy, validatePolicy } from "@/storage/decoration";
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
const error = ref("");
const busy = ref(false);
function hasEntries(library?: ExternalLibrary) {
  return Boolean(library?.files.length || library?.folders?.length);
}
const targetLocked = computed(() => hasEntries(initial.value));

function edit(library?: ExternalLibrary) {
  initial.value = library;
  decoration.value = { ...(library?.config.decoration ?? defaultPolicy()) };
  form.value = library ? { ...library.config } : {
    name: "", protocol: "webdav", mode: "direct", endpoint: "", region: "us-east-1",
  };
  error.value = "";
}

function close() {
  if (busy.value) return;
  form.value = undefined;
  initial.value = undefined;
  error.value = "";
}

async function submit() {
  if (busy.value || !form.value) return;
  const draft = form.value;
  const policy = decoration.value;
  try {
    validatePolicy(policy);
  } catch {
    error.value = t("decoration.invalid");
    return;
  }
  const common = {
    name: draft.name.trim(), endpoint: draft.endpoint.trim(), mode: draft.mode,
    // Leave untouched libraries readable by clients using the original catalog.
    decoration: policy.shape || policy.carrier !== "raw" ? { ...policy } : undefined,
  };
  const config: ExternalConfig = draft.protocol === "webdav"
    ? { ...common, protocol: "webdav", username: draft.username, password: draft.password }
    : { ...common, protocol: "s3", bucket: draft.bucket?.trim(), prefix: draft.prefix?.trim(),
        region: draft.region?.trim() || "us-east-1", accessKeyId: draft.accessKeyId?.trim(), secretAccessKey: draft.secretAccessKey };
  try {
    if (!config.name) throw new Error();
    validateConfig(config);
  } catch {
    error.value = t("external.invalidConfig");
    return;
  }
  const library = initial.value ?? { id: crypto.randomUUID(), revision: 0, files: [] };
  // Retain this ID and expected revision if the server accepted a request but its response was lost.
  initial.value = { ...library, config };
  busy.value = true;
  error.value = "";
  try {
    await save({ ...library, config });
    form.value = undefined;
    initial.value = undefined;
    toast.success(t("toast.saved"));
  } catch (e) {
    error.value = explain(e);
    await refresh();
  } finally {
    busy.value = false;
  }
}

async function disconnect(library: ExternalLibrary) {
  if (busy.value || hasEntries(library)) return;
  if (!await confirm.confirm({ message: t("external.removeConfirm", { name: library.config.name }),
      danger: true, confirmText: t("external.remove") })) return;
  busy.value = true;
  try {
    await removeLibrary(library);
    toast.success(t("toast.deleted"));
  } catch (e) {
    toast.error(explain(e));
  } finally {
    await refresh();
    busy.value = false;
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
    <form v-if="form" class="external-form grid gap-3" @submit.prevent="submit">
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
      <p v-if="error" role="alert" class="text-sm text-danger">{{ error }}</p>
      <div class="flex justify-end gap-2">
        <DfButton variant="ghost" :disabled="busy" @click="close">{{ t("common.cancel") }}</DfButton>
        <DfButton type="submit" :loading="busy">{{ t("common.save") }}</DfButton>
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
