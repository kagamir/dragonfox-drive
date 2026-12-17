<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { FileLock2, FileText, Film, FolderTree, Image, Images } from "lucide-vue-next";
import { defaultPolicy, validatePolicy, MIN_KIB, MAX_KIB, MAX_STD_KIB, type DecorationPolicy } from "@/storage/decoration";

const { t } = useI18n();
const uid = useId();
defineProps<{ external?: boolean }>();
// Both callers own an editable copy, never the live account or library settings.
const policy = defineModel<DecorationPolicy>({ required: true });
const formats = [
  { value: "raw", icon: FileLock2 },
  { value: "png", icon: Image },
  { value: "bmp", icon: Images },
  { value: "avi", icon: Film },
  { value: "pdf", icon: FileText },
] as const;
const parameters = [
  { key: "meanKiB", min: MIN_KIB, max: MAX_KIB },
  { key: "stdKiB", min: 0, max: MAX_STD_KIB },
] as const;

const valid = computed(() => {
  try { validatePolicy(policy.value); return true; }
  catch { return false; }
});

function toggleShape() {
  // An invalid number must not keep a now-hidden form field from saving.
  if (!valid.value) {
    const { meanKiB, stdKiB } = defaultPolicy();
    Object.assign(policy.value, { meanKiB, stdKiB });
  }
  policy.value.shape = !policy.value.shape;
}

// Plot relative density on the actual sampling interval. Sample in standard
// deviations so even a 1 KiB spread includes the peak on a 4032 KiB axis.
const chart = computed(() => {
  if (!valid.value) return;
  const { meanKiB: mean, stdKiB: std } = policy.value;
  const { min, max } = parameters[0];
  const x = (size: number) => 480 * (size - min) / (max - min);
  if (!std) return { peak: x(mean), curve: "" };
  const start = Math.max(min, mean - 5 * std);
  const end = Math.min(max, mean + 5 * std);
  const path = start > min ? ["M0,100"] : [];
  for (let i = 0; i <= 160; i++) {
    const size = start + (end - start) * i / 160;
    const z = (size - mean) / std;
    const y = 100 - 96 * Math.exp(-0.5 * z * z);
    path.push(`${path.length ? "L" : "M"}${x(size).toFixed(2)},${y.toFixed(2)}`);
  }
  if (end < max) path.push("L480,100");
  return { peak: x(mean), curve: path.join(" ") };
});
</script>

<template>
  <div class="grid min-w-0 gap-4 text-sm text-fg">
    <p class="flex items-start gap-2 rounded-lg bg-bg p-3 text-xs text-fg-muted">
      <FolderTree class="size-4 shrink-0" aria-hidden="true" />
      {{ t(external ? "decoration.externalLayout" : "decoration.localLayout") }}
    </p>

    <div class="grid min-w-0 gap-2">
      <label class="flex items-start gap-3">
        <input :checked="policy.shape" name="shape" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-brand" @change="toggleShape" />
        <span>
          <span class="font-medium">{{ t("decoration.shape") }}</span>
          <span class="mt-0.5 block text-xs text-fg-muted">{{ t("decoration.shapeHint") }}</span>
        </span>
      </label>
      <div v-if="policy.shape" class="grid min-w-0 gap-3 rounded-xl bg-bg p-3">
        <div class="grid gap-3 sm:grid-cols-2">
          <div v-for="{ key, min, max } in parameters" :key="key" class="grid min-w-0 gap-1">
            <label :for="uid + key" class="text-xs font-medium">{{ t('decoration.' + key) }} (KiB)</label>
            <input :id="uid + key" v-model.number="policy[key]" :name="key" type="number" required
              :min="min" :max="max" step="1" class="w-full min-w-0 rounded-lg border border-border bg-surface px-3 py-1.5 tabular-nums" />
            <input v-model.number="policy[key]" type="range" :min="min" :max="max" step="1"
              :aria-label="t('decoration.' + key) + ' (KiB)'" class="w-full min-w-0 accent-brand" />
          </div>
        </div>
        <figure v-if="chart" class="min-w-0 text-xs text-fg-muted">
          <figcaption class="mb-2 flex flex-wrap justify-between gap-1">
            <span>{{ t(policy.stdKiB ? "decoration.distribution" : "decoration.fixed") }}</span>
            <span class="font-medium text-fg tabular-nums">μ {{ policy.meanKiB }} KiB · σ {{ policy.stdKiB }} KiB</span>
          </figcaption>
          <svg viewBox="0 0 480 100" preserveAspectRatio="none" class="h-24 w-full overflow-visible text-brand"
            role="img" :aria-label="t('decoration.chart', { mean: policy.meanKiB, std: policy.stdKiB })">
            <path d="M0 100H480 M0 52H480 M0 4H480" stroke="currentColor" stroke-opacity=".18" />
            <template v-if="chart.curve">
              <path :d="chart.curve + ' L480,100 H0 Z'" fill="currentColor" fill-opacity=".13" />
              <path :d="chart.curve" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke" />
            </template>
            <line :x1="chart.peak" :x2="chart.peak" y1="4" y2="100" stroke="currentColor"
              :stroke-dasharray="chart.curve ? '4 4' : undefined" :stroke-width="chart.curve ? 1.5 : 4" />
          </svg>
          <div class="mt-1 flex justify-between tabular-nums"><span>{{ MIN_KIB }} KiB</span><span>{{ MAX_KIB }} KiB</span></div>
          <p class="mt-2">{{ t(policy.stdKiB ? "decoration.truncated" : "decoration.zero") }}</p>
        </figure>
        <p v-else role="alert" class="text-xs text-danger">{{ t("decoration.invalid") }}</p>
      </div>
    </div>

    <fieldset class="min-w-0">
      <legend class="mb-2 font-medium">{{ t("decoration.carrier") }}</legend>
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <label v-for="{ value, icon } in formats" :key="value"
          class="col-span-1 flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-1 first:col-span-2 sm:first:col-span-1 py-2.5 text-xs font-medium has-focus-visible:outline-2 has-focus-visible:outline-brand"
          :class="policy.carrier === value ? 'border-brand bg-brand-soft text-brand' : 'border-border hover:bg-bg'">
          <input v-model="policy.carrier" :name="uid + '-carrier'" type="radio" :value="value" class="sr-only" />
          <component :is="icon" class="size-4 shrink-0" aria-hidden="true" />
          {{ t("decoration." + value) }}
        </label>
      </div>
      <p v-if="policy.carrier !== 'raw'" class="mt-2 text-xs text-fg-muted">
        {{ t("decoration.carrierHint") }}
        <span v-if="policy.shape">{{ t("decoration.rounding") }}</span>
      </p>
    </fieldset>
  </div>
</template>
