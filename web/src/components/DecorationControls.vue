<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { FileLock2, FileText, Film, Image, Images } from "lucide-vue-next";
import {
  defaultPolicy, geometry, hasValidSizes, isRangeTooNarrow, minimumTarget,
  MIN_KIB, MAX_KIB, MAX_STD_KIB, type Carrier, type DecorationPolicy,
} from "@/storage/decoration";

const { t } = useI18n();
const uid = useId();
defineProps<{ external?: "webdav" | "s3" }>();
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
  { key: "minKiB", min: MIN_KIB, max: MAX_KIB },
  { key: "maxKiB", min: MIN_KIB, max: MAX_KIB },
  { key: "meanKiB", min: MIN_KIB, max: MAX_KIB },
  { key: "stdKiB", min: 0, max: MAX_STD_KIB },
] as const;

const validSizes = computed(() => hasValidSizes(policy.value));
const tooNarrow = computed(() => validSizes.value && isRangeTooNarrow(policy.value));

const estimateKiB = computed(() => {
  const { shape, meanKiB } = policy.value;
  return shape && Number.isInteger(meanKiB) && meanKiB >= MIN_KIB && meanKiB <= MAX_KIB
    ? meanKiB : defaultPolicy().meanKiB;
});

function payloadShare(carrier: Carrier) {
  if (carrier === "raw") return "100%";
  let target = estimateKiB.value * 1024;
  if (validSizes.value && policy.value.shape) {
    const candidate = { ...policy.value, carrier };
    if (isRangeTooNarrow(candidate)) return "—";
    target = Math.max(target, minimumTarget(candidate));
  }
  const { size, capacity } = geometry(carrier, target, policy.value.dense);
  // Even a large bitmap has a header. Avoid rounding it up to 100%.
  const tenths = Math.round(1000 * capacity / size);
  return tenths === 1000 ? ">99.9%" : `≈${(tenths / 10).toFixed(1)}%`;
}

function selectCarrier(carrier: Carrier) {
  policy.value.carrier = carrier;
  if (carrier === "raw") delete policy.value.dense;
}

function toggleDense() {
  if (policy.value.dense) delete policy.value.dense;
  else policy.value.dense = true;
}

function toggleShape() {
  // An invalid number must not keep a now-hidden form field from saving.
  if (!validSizes.value || tooNarrow.value) {
    const { meanKiB, stdKiB, minKiB, maxKiB } = defaultPolicy();
    Object.assign(policy.value, { meanKiB, stdKiB, minKiB, maxKiB });
  }
  policy.value.shape = !policy.value.shape;
}

// Plot relative density on the actual sampling interval. Sample in standard
// deviations so even a 1 KiB spread includes the peak on a 4032 KiB axis.
const chart = computed(() => {
  if (!validSizes.value || tooNarrow.value) return;
  const { meanKiB: mean, stdKiB: std, minKiB: min = MIN_KIB, maxKiB: max = MAX_KIB } = policy.value;
  if (min === max) return { peak: 240, curve: "" };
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
    <label class="flex cursor-pointer items-center justify-between gap-3 rounded-lg bg-bg p-3">
      <span>
        <span class="font-medium">{{ t("decoration.flat") }}</span>
        <span class="mt-0.5 block text-xs text-fg-muted">{{ t(external ? "decoration.externalLayout" : "decoration.localLayout") }}</span>
        <span v-if="external === 'webdav' && !policy.flat" class="mt-1 block text-xs text-fg-muted">{{ t("external.webdavBuckets") }}</span>
      </span>
      <input v-model="policy.flat" type="checkbox" role="switch" name="flat" class="peer sr-only"
        :aria-label="t('decoration.flat')" />
      <span aria-hidden="true" class="flex h-5 w-9 shrink-0 items-center rounded-full bg-fg-muted p-0.5 transition-colors peer-checked:bg-brand peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand">
        <span class="size-4 rounded-full bg-white shadow-sm transition-transform" :class="{ 'translate-x-4': policy.flat }" />
      </span>
    </label>

    <div class="grid min-w-0 gap-2">
      <label class="flex items-start gap-3">
        <input :checked="policy.shape" name="shape" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-brand" @change="toggleShape" />
        <span>
          <span class="font-medium">{{ t("decoration.shape") }}</span>
          <span class="mt-0.5 block text-xs text-fg-muted">{{ t("decoration.shapeHint") }}</span>
        </span>
      </label>
      <div v-if="policy.shape" class="grid min-w-0 gap-3 rounded-xl bg-bg p-3">
        <div class="grid grid-cols-2 gap-3">
          <div v-for="{ key, min, max } in parameters" :key="key" class="grid min-w-0 gap-1">
            <label :for="uid + key" class="text-xs font-medium">{{ t('decoration.' + key) }} (KiB)</label>
            <input :id="uid + key" v-model.number="policy[key]" :name="key" type="number" required
              :min="min" :max="max" step="1" class="w-full min-w-0 rounded-lg border border-border bg-surface px-3 py-1.5 tabular-nums" />
            <input v-model.number="policy[key]" type="range"
              :min="key === 'meanKiB' && validSizes ? policy.minKiB : min"
              :max="key === 'meanKiB' && validSizes ? policy.maxKiB : max" step="1"
              :aria-label="t('decoration.' + key) + ' (KiB)'" class="w-full min-w-0 accent-brand" />
          </div>
        </div>
        <figure v-if="chart" class="min-w-0 text-xs text-fg-muted">
          <figcaption class="mb-2 flex flex-wrap justify-between gap-1">
            <span>{{ t(chart.curve ? "decoration.distribution" : "decoration.fixed") }}</span>
            <span class="font-medium text-fg tabular-nums">μ {{ policy.meanKiB }} KiB · σ {{ policy.stdKiB }} KiB</span>
          </figcaption>
          <svg viewBox="0 0 480 100" preserveAspectRatio="none" class="h-24 w-full overflow-visible text-brand"
            role="img" :aria-label="t('decoration.chart', { mean: policy.meanKiB, std: policy.stdKiB, min: policy.minKiB, max: policy.maxKiB })">
            <path d="M0 100H480 M0 52H480 M0 4H480" stroke="currentColor" stroke-opacity=".18" />
            <template v-if="chart.curve">
              <path :d="chart.curve + ' L480,100 H0 Z'" fill="currentColor" fill-opacity=".13" />
              <path :d="chart.curve" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke" />
            </template>
            <line :x1="chart.peak" :x2="chart.peak" y1="4" y2="100" stroke="currentColor"
              :stroke-dasharray="chart.curve ? '4 4' : undefined" :stroke-width="chart.curve ? 1.5 : 4" />
          </svg>
          <div v-if="policy.minKiB === policy.maxKiB" class="mt-1 text-center tabular-nums">{{ policy.minKiB }} KiB</div>
          <div v-else class="mt-1 flex justify-between tabular-nums"><span>{{ policy.minKiB }} KiB</span><span>{{ policy.maxKiB }} KiB</span></div>
          <p class="mt-2">{{ t(chart.curve ? "decoration.truncated" : "decoration.zero") }}</p>
        </figure>
        <p v-else role="alert" class="text-xs text-danger">{{ t(tooNarrow ? "decoration.tooNarrow" : "decoration.invalid") }}</p>
      </div>
    </div>

    <fieldset class="min-w-0">
      <legend class="mb-2 font-medium">{{ t("decoration.carrier") }}</legend>
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <label v-for="{ value, icon } in formats" :key="value"
          class="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border px-1 first:col-span-2 sm:first:col-span-1 py-2.5 text-xs font-medium has-focus-visible:outline-2 has-focus-visible:outline-brand"
          :class="policy.carrier === value ? 'border-brand bg-brand-soft text-brand' : 'border-border hover:bg-bg'">
          <input :checked="policy.carrier === value" :name="uid + '-carrier'" type="radio" :value="value"
            class="sr-only" @change="selectCarrier(value)" />
          <span class="flex items-center gap-1.5">
            <component :is="icon" class="size-4 shrink-0" aria-hidden="true" />
            {{ t("decoration." + value) }}
          </span>
          <span class="tabular-nums" :class="{ 'text-fg-muted': policy.carrier !== value }">{{ payloadShare(value) }}</span>
        </label>
      </div>
      <p class="mt-2 text-xs text-fg-muted">{{ t("decoration.share", { size: estimateKiB }) }}</p>
      <div v-if="policy.carrier !== 'raw'" class="mt-3 grid gap-2">
        <label class="flex cursor-pointer items-center justify-between gap-3 rounded-lg bg-bg p-3">
          <span>
            <span class="font-medium">{{ t("decoration.dense") }}</span>
            <span class="mt-0.5 block text-xs text-fg-muted">{{ t("decoration.denseHint") }}</span>
          </span>
          <input :checked="policy.dense" type="checkbox" role="switch" name="dense" class="peer sr-only"
            :aria-label="t('decoration.dense')" @change="toggleDense" />
          <span aria-hidden="true" class="flex h-5 w-9 shrink-0 items-center rounded-full bg-fg-muted p-0.5 transition-colors peer-checked:bg-brand peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand">
            <span class="size-4 rounded-full bg-white shadow-sm transition-transform" :class="{ 'translate-x-4': policy.dense }" />
          </span>
        </label>
        <p class="text-xs text-fg-muted">
          {{ t("decoration.carrierHint") }}
          <span v-if="policy.shape">{{ t("decoration.rounding") }}</span>
        </p>
      </div>
    </fieldset>
    <p v-if="external" class="text-xs font-medium">{{ t("decoration.upgrade") }}</p>
  </div>
</template>
