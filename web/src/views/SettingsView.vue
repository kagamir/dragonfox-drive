<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { storeToRefs } from "pinia";
import { useAuthStore } from "@/stores/auth";
import { useIntegrityStore } from "@/stores/integrity";
import { devicesApi } from "@/api/devices";
import type { DeviceItem } from "@/api/types";
import { relativeTime } from "@/util/time";
import { useConfirm } from "@/composables/useConfirm";
import { useToast } from "@/composables/useToast";
import AppHeader from "@/components/AppHeader.vue";
import DfCard from "@/components/ui/DfCard.vue";
import DfButton from "@/components/ui/DfButton.vue";
import DfBadge from "@/components/ui/DfBadge.vue";
import DfSegmented from "@/components/ui/DfSegmented.vue";
import LocalStorageSettings from "@/components/LocalStorageSettings.vue";
import ExternalLibrarySettings from "@/components/ExternalLibrarySettings.vue";
import { Laptop } from "lucide-vue-next";

const { t } = useI18n();
const auth = useAuthStore();
const router = useRouter();
const confirm = useConfirm();
const toast = useToast();
const integrity = useIntegrityStore();
const { enabled: integrityEnabled, pinned, lastChecked, updateAvailable, swScriptHash } = storeToRefs(integrity);

const props = defineProps<{ openLibraries?: boolean }>();
const tab = ref<"account" | "devices" | "integrity" | "local" | "libraries">(props.openLibraries ? "libraries" : "account");
const devices = ref<DeviceItem[]>([]);
const devicesError = ref<string | null>(null);
const busyId = ref<string | null>(null);
const busySignOut = ref(false);
const checking = ref(false);

const androidDevice = /(?:^| · )Android(?: [\w.-]+)?$/;

async function onCheckForUpdate(): Promise<void> {
  checking.value = true;
  try {
    await Promise.all([integrity.checkForUpdate(), integrity.computeSwScriptHash()]);
  } finally {
    checking.value = false;
  }
}

async function refreshDevices(): Promise<void> {
  try {
    devices.value = await devicesApi.list();
    devicesError.value = null;
  } catch {
    devicesError.value = t("settings.devicesLoadFailed");
  }
}

async function onRevokeDevice(id: string): Promise<void> {
  if (!(await confirm.confirm({ message: t("settings.revokeDeviceConfirm"), danger: true, confirmText: t("settings.revokeDevice") }))) return;
  busyId.value = id;
  try {
    await devicesApi.revoke(id);
    await refreshDevices();
    toast.success(t("settings.deviceRevoked"));
  } catch {
    toast.error(t("settings.revokeFailed"));
  } finally {
    busyId.value = null;
  }
}

async function onSignOut(): Promise<void> {
  busySignOut.value = true;
  try {
    await auth.logout();
    router.push({ name: "login" });
  } finally {
    busySignOut.value = false;
  }
}

onMounted(async () => {
  await refreshDevices();
});
</script>

<template>
  <div class="min-h-screen bg-bg">
    <AppHeader :username="auth.username ?? t('common.me')" active="settings" />
    <main class="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
      <h1 class="mb-4 text-xl font-bold text-fg">{{ t("settings.settings") }}</h1>
      <DfSegmented
        v-model="tab"
        :options="[
          { value: 'account', label: t('settings.account') },
          { value: 'devices', label: t('settings.devices') },
          { value: 'integrity', label: t('integrity.tab') },
          { value: 'local', label: t('decoration.local') },
          { value: 'libraries', label: t('external.title') },
        ]"
        class="mb-4 flex-wrap"
      />

      <DfCard v-if="tab === 'account'" :header="t('settings.account')">
        <p class="text-sm text-fg">{{ t("settings.signedInAs") }}：<strong>{{ auth.username }}</strong></p>
        <template #footer>
          <DfButton variant="ghost" size="sm" data-testid="sign-out-btn" :loading="busySignOut" @click="onSignOut">{{ t("settings.signOut") }}</DfButton>
        </template>
      </DfCard>

      <DfCard v-else-if="tab === 'devices'" :header="t('settings.devices')">
        <p v-if="devicesError" class="text-sm text-danger">{{ devicesError }}</p>
        <p v-else-if="!devices.length" class="text-sm text-fg-muted">{{ t("settings.noDevices") }}</p>
        <ul v-else class="flex flex-col gap-2">
          <li
            v-for="d in devices"
            :key="d.id"
            class="flex items-center gap-3 rounded-lg border border-border p-3"
          >
            <svg
              v-if="androidDevice.test(d.name)"
              data-device-icon="android"
              aria-hidden="true"
              viewBox="0 0 24 24"
              class="size-5 shrink-0 text-success"
            >
              <path d="m6 4 2.4 4.1m9.6-4.1-2.4 4.1" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
              <path fill="currentColor" fill-rule="evenodd" d="M1 18.5a11 11 0 0 1 22 0Zm6-5a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm8 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Z" />
            </svg>
            <Laptop v-else aria-hidden="true" class="size-5 shrink-0 text-fg-muted" />
            <div class="min-w-0 flex-1">
              <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-fg">
                <span class="[overflow-wrap:anywhere]">{{ d.name === "Unknown browser · Android" ? t("settings.legacyAndroid") : d.name }}</span>
                <DfBadge v-if="d.id === auth.deviceId" variant="proc">{{ t("settings.currentDevice") }}</DfBadge>
              </p>
              <dl class="mt-1 flex flex-col gap-y-0.5 text-xs text-fg-muted sm:flex-row sm:flex-wrap sm:gap-x-4">
                <div class="flex flex-wrap gap-x-1">
                  <dt>{{ t("settings.lastSeen") }}</dt>
                  <dd>{{ relativeTime(d.last_seen_at) }}</dd>
                </div>
                <div class="flex min-w-0 flex-wrap gap-x-1">
                  <dt>{{ t("settings.ipAddress") }}</dt>
                  <dd v-if="d.ip_address" dir="ltr" class="font-mono select-all [overflow-wrap:anywhere]">{{ d.ip_address }}</dd>
                  <dd v-else>{{ t("settings.ipNotRecorded") }}</dd>
                </div>
              </dl>
            </div>
            <DfButton
              v-if="d.id === auth.deviceId"
              variant="ghost"
              size="sm"
              class="shrink-0"
              data-testid="sign-out-btn"
              :loading="busySignOut"
              @click="onSignOut"
            >{{ t("settings.signOut") }}</DfButton>
            <DfButton
              v-else
              variant="danger"
              size="sm"
              class="shrink-0"
              data-testid="revoke-device-btn"
              :loading="busyId === d.id"
              @click="onRevokeDevice(d.id)"
            >{{ t("settings.revokeDevice") }}</DfButton>
          </li>
        </ul>
      </DfCard>

      <LocalStorageSettings v-if="tab === 'local'" />
      <ExternalLibrarySettings v-if="tab === 'libraries'" />

      <div v-if="tab === 'integrity'">
        <DfCard>
          <h2 class="mb-2 text-base font-semibold text-fg">{{ t("integrity.panelHeading") }}</h2>
          <p class="mb-4 text-sm" :class="integrityEnabled ? 'text-green-500' : 'text-fg-muted'">
            {{ integrityEnabled ? t("integrity.statusEnabled") : t("integrity.statusDisabled") }}
          </p>
          <dl class="mb-4 space-y-2 text-sm">
            <div class="flex justify-between gap-4">
              <dt class="text-fg-muted">{{ t("integrity.currentVersion") }}</dt>
              <dd class="font-mono text-fg break-all">{{ pinned?.buildHash ?? "—" }}</dd>
            </div>
            <div class="flex justify-between gap-4">
              <dt class="text-fg-muted">{{ t("integrity.lastChecked") }}</dt>
              <dd class="text-fg">{{ lastChecked ? relativeTime(new Date(lastChecked).toISOString()) : t("integrity.never") }}</dd>
            </div>
            <div class="flex justify-between gap-4">
              <dt class="text-fg-muted">{{ t("integrity.swScriptHash") }}</dt>
              <dd class="font-mono text-fg break-all">{{ swScriptHash ?? "—" }}</dd>
            </div>
          </dl>
          <p v-if="!updateAvailable" class="mb-4 text-sm text-fg-muted">{{ t("integrity.noUpdate") }}</p>
          <DfButton :loading="checking" @click="onCheckForUpdate">{{ t("integrity.checkNow") }}</DfButton>
          <p class="mt-3 text-sm text-fg-muted">{{ t("integrity.verifyHint") }}</p>
        </DfCard>
      </div>
    </main>
  </div>
</template>
