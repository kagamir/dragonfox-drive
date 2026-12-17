<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { http, trackSession } from "@/api/client";
import { useToast } from "@/composables/useToast";
import { defaultPolicy, hasValidSizes, isRangeTooNarrow, validatePolicy, type DecorationPolicy } from "@/storage/decoration";
import DfCard from "@/components/ui/DfCard.vue";
import DfButton from "@/components/ui/DfButton.vue";
import DecorationControls from "./DecorationControls.vue";

const { t } = useI18n();
const toast = useToast();
const endpoint = "/api/storage-decoration";
const policy = ref<DecorationPolicy>();
const valid = computed(() => policy.value && hasValidSizes(policy.value) && !isRangeTooNarrow(policy.value));
const busy = ref(false);
const error = ref("");
const sameSession = trackSession();

async function load() {
  error.value = "";
  try {
    const result = await http.get<DecorationPolicy>(endpoint);
    validatePolicy(result);
    if (sameSession()) policy.value = { ...defaultPolicy(), ...result };
  } catch {
    error.value = t("decoration.loadFailed");
  }
}

async function save() {
  if (busy.value || !policy.value || !valid.value || !sameSession()) return;
  error.value = "";
  busy.value = true;
  try {
    const result = await http.put<DecorationPolicy>(endpoint, { ...policy.value });
    validatePolicy(result);
    if (!sameSession()) return;
    policy.value = { ...defaultPolicy(), ...result };
    toast.success(t("toast.saved"));
  } catch {
    error.value = t("toast.saveFailed");
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <DfCard>
    <template #header><h2>{{ t("decoration.title") }}</h2></template>
    <form v-if="policy" class="grid gap-5" @submit.prevent="save">
      <p class="text-sm text-fg-muted">{{ t("decoration.localHint") }}</p>
      <fieldset :disabled="busy" class="min-w-0 disabled:opacity-70">
        <DecorationControls v-model="policy" />
      </fieldset>
      <p v-if="error" role="alert" class="text-sm text-danger">{{ error }}</p>
      <div class="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
        <DfButton variant="ghost" :disabled="busy" @click="policy = defaultPolicy(); error = ''">{{ t("decoration.reset") }}</DfButton>
        <DfButton type="submit" :loading="busy" :disabled="!valid">{{ t("common.save") }}</DfButton>
      </div>
    </form>
    <div v-else-if="error" role="alert" class="flex flex-wrap items-center gap-3 text-sm text-danger">
      {{ error }}
      <DfButton size="sm" variant="ghost" @click="load">{{ t("external.retry") }}</DfButton>
    </div>
    <p v-else class="text-sm text-fg-muted">{{ t("common.loading") }}</p>
  </DfCard>
</template>
