<script setup lang="ts">
import { onMounted, onUnmounted, watch } from "vue";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
import { useAuthStore } from "@/stores/auth";
import { useConfigStore } from "@/stores/config";
import { useRouter } from "vue-router";
import { didStoredSessionChange, nextRenewalDelay } from "@/api/client";
import { useToast } from "@/composables/useToast";
import { useIntegrityStore } from "@/stores/integrity";
import DfToastContainer from "@/components/ui/DfToastContainer.vue";
import DfConfirmDialog from "@/components/ui/DfConfirmDialog.vue";
import DfPromptDialog from "@/components/ui/DfPromptDialog.vue";
import UpdatePrompt from "@/components/UpdatePrompt.vue";

const { t } = useI18n();
const auth = useAuthStore();
const config = useConfigStore();

const integrity = useIntegrityStore();
const toast = useToast();
const { firstPin } = storeToRefs(integrity);
watch(firstPin, (v) => {
  if (v) toast.info(t("integrity.pinnedToast"), 8000);
});

const router = useRouter();
let renewalTimer: number | undefined;

function scheduleRenewal() {
  window.clearTimeout(renewalTimer);
  const delay = nextRenewalDelay();
  if (delay !== null) renewalTimer = window.setTimeout(resumeSession, delay);
}

async function resumeSession() {
  const wasAuthenticated = auth.isAuthenticated;
  await auth.renewWhileVisible();
  scheduleRenewal();
  const route = router.currentRoute.value;
  if (!wasAuthenticated && auth.isAuthenticated && route.name === "login") {
    await router.replace(typeof route.query.redirect === "string" ? route.query.redirect : "/drive");
  }
}
function accountChanged(event: StorageEvent) {
  if (didStoredSessionChange(event)) window.location.reload();
}

watch(() => auth.isAuthenticated, (active) => {
  const route = router.currentRoute.value;
  if (!active && route.meta.requiresAuth) {
    void router.replace({ name: "login", query: { redirect: route.fullPath } });
  }
});

watch(() => [auth.isRestoring, auth.isAuthenticated], scheduleRenewal);

onMounted(() => {
  scheduleRenewal();
  document.addEventListener("visibilitychange", resumeSession);
  window.addEventListener("online", resumeSession);
  window.addEventListener("pageshow", resumeSession);
  window.addEventListener("storage", accountChanged);
  void config.load();
});
onUnmounted(() => {
  window.clearTimeout(renewalTimer);
  document.removeEventListener("visibilitychange", resumeSession);
  window.removeEventListener("online", resumeSession);
  window.removeEventListener("pageshow", resumeSession);
  window.removeEventListener("storage", accountChanged);
});
</script>

<template>
  <div v-if="auth.isRestoring" class="fixed inset-0 flex items-center justify-center bg-bg">
    <div class="flex flex-col items-center gap-3 text-fg-muted">
      <span class="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      <span class="text-sm">{{ t("common.loading") }}</span>
    </div>
  </div>
  <template v-else>
    <RouterView />
    <DfToastContainer />
    <DfConfirmDialog />
    <DfPromptDialog />
    <UpdatePrompt />
  </template>
</template>
