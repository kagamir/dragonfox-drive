<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { useFoldersStore } from "@/stores/folders";
import { mountRoot } from "@/util/mountId";
import { CornerUpLeft } from "lucide-vue-next";
import DfModal from "@/components/ui/DfModal.vue";
import FileTypeIcon from "@/components/FileTypeIcon.vue";

const props = defineProps<{ open: boolean; excludeIds?: string[] }>();
const emit = defineEmits<{ pick: [dest: string | null]; cancel: [] }>();
const { t } = useI18n();
const folders = useFoldersStore();

// Moving a mount itself changes its local parent. Inside a library, only
// offer destinations backed by that same catalog.
const root = computed(() => mountRoot(folders.currentFolderId));
const destinations = computed(() => {
  const excluded = new Set(props.excludeIds);
  const children = new Map<string | null, { id: string; name: string }[]>();
  for (const node of folders.navigation.values()) {
    if (mountRoot(node.id) !== root.value || node.id === root.value || excluded.has(node.id)) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const result: { id: string; name: string; depth: number }[] = [];
  const stack = [{ id: root.value, depth: -1 }];
  while (stack.length) {
    const parent = stack.pop()!;
    if (parent.id !== root.value) {
      result.push({ id: parent.id!, name: folders.navigation.get(parent.id!)!.name, depth: parent.depth });
    }
    const list = children.get(parent.id) ?? [];
    for (const child of list.sort((a, b) => b.name.localeCompare(a.name))) {
      stack.push({ id: child.id, depth: parent.depth + 1 });
    }
  }
  return result;
});
</script>

<template>
  <DfModal :open="open" :title="t('drive.moveTo')" size="sm" @close="emit('cancel')">
    <ul class="flex flex-col gap-0.5">
      <li>
        <button class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-fg hover:bg-bg" data-testid="move-root-btn" @click="emit('pick', root)">
          <CornerUpLeft class="h-4 w-4 text-fg-muted" /> {{ root ? folders.navigation.get(root)?.name : t("drive.root") }}
        </button>
      </li>
      <li v-for="d in destinations" :key="d.id" :style="{ paddingInlineStart: Math.min(d.depth, 8) + 'rem' }">
        <button class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-fg hover:bg-bg" @click="emit('pick', d.id)">
          <FileTypeIcon :name="d.name" is-folder />
          <span class="truncate">{{ d.name }}</span>
        </button>
      </li>
      <li v-if="!destinations.length" class="px-3 py-2 text-sm text-fg-muted">{{ t("drive.noOtherFolders") }}</li>
    </ul>
  </DfModal>
</template>
