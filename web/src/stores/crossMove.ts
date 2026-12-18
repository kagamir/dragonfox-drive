import { ApiError, trackSession } from "@/api/client";
import { filesApi } from "@/api/files";
import type { FileMeta, LocalSnapshot } from "@/api/types";
import { chunkCount } from "@/crypto/file";
import { validFolderName } from "@/external/catalog";
import type { MoveTree } from "@/external/receiveMove";
import { i18n } from "@/locales";
import { isMounted, mountId, mountRoot } from "@/util/mountId";
import { useFilesStore } from "./files";
import { useFoldersStore } from "./folders";
import { useMountsStore } from "./mounts";

const { t } = i18n.global;
export class MoveError extends Error {}
export type MoveItem = { kind: "file" | "folder"; id: string };
export interface MoveProgress {
  name: string;
  index: number;
  count: number;
  ratio: number;
  finishing?: boolean;
}

function changed(): never {
  throw new MoveError(t("drive.moveChanged"));
}

async function localSnapshot(): Promise<LocalSnapshot> {
  const folder_snapshot = await useFoldersStore().loadTree();
  const file_snapshot = await useFilesStore().refresh();
  if (!folder_snapshot || !file_snapshot) changed();
  return { folder_snapshot, file_snapshot };
}

// Resolve the entire selection from a fresh, unfiltered listing. Include empty
// folders, but never descend through a mount or skip pending uploads.
function planMove(items: MoveItem[], from: string | null, dest: string | null, report: (p: MoveProgress) => void) {
  const folders = useFoldersStore(), files = useFilesStore();
  const nodes = folders.navigation;
  const root = mountRoot(from);
  if ((dest && !nodes.has(dest)) || (from && !nodes.has(from)) || !items.length || root === mountRoot(dest)) changed();
  const selected = new Map(items.map(item => [item.id, item.kind]));
  const names = new Set<string>();
  for (const node of nodes.values()) if (node.parentId === dest) names.add(node.name);
  for (const file of files.filesWithParent(dest)) {
    const name = files.displayNames[file.id];
    if (name) names.add(name);
  }
  const siblingNames = new Map<string | null, Set<string>>([[from, names]]);
  function reserve(parent: string | null, name: string) {
    const siblings = siblingNames.get(parent) ?? new Set<string>();
    if (siblings.has(name)) throw new MoveError(t("drive.moveDuplicate", { name }));
    siblings.add(name);
    siblingNames.set(parent, siblings);
  }

  const tree: MoveTree = {
    folders: [], files: [],
    async read(meta) {
      const content = await files.openContent(meta);
      if (content.manifest.size !== meta.total_size || chunkCount(content.manifest.size) !== meta.chunk_count ||
          content.manifest.name !== files.displayNames[meta.id]) changed();
      return content;
    },
    progress(name, index, ratio) { report({ name, index: index + 1, count: tree.files.length, ratio }); },
  };
  const children = new Map<string | null, string[]>();
  for (const node of nodes.values()) {
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node.id);
    children.set(node.parentId, siblings);
  }
  const parents = new Set<string | null>([from]);
  for (const parent of parents) {
    for (const id of children.get(parent) ?? []) {
      if (parent === from && selected.get(id) !== "folder") continue;
      const node = nodes.get(id)!;
      if (node.provider || mountRoot(id) !== root) throw new MoveError(t("drive.localMountOnly"));
      if (parents.has(id) || !validFolderName(node.name)) changed();
      reserve(parent, node.name);
      if (parent === from) selected.delete(id);
      parents.add(id);
      tree.folders.push({ id, name: node.name, parent: parent === from ? null : parent,
        mode: node.mode === "auto" ? undefined : node.mode });
    }
  }
  if (!root && tree.folders.length && files.unplacedFileCount) changed();
  function append(meta: FileMeta, parent: string | null | undefined) {
    if (parent === undefined || !parents.has(parent) || (parent === from && selected.get(meta.id) !== "file")) return;
    const name = files.displayNames[meta.id];
    if (meta.status !== "ready" || !name || mountRoot(meta.id) !== root) changed();
    reserve(parent, name);
    if (parent === from) selected.delete(meta.id);
    tree.files.push({ meta, parent: parent === from ? null : parent, name });
  }
  if (root) {
    for (const parent of parents) for (const meta of files.filesWithParent(parent)) append(meta, parent);
  } else {
    for (const meta of files.files) append(meta, files.fileParents[meta.id]);
  }
  if (selected.size) changed();
  return tree;
}

async function copyIntoLocal(tree: MoveTree, dest: string | null, folderSnapshot: string, signal: AbortSignal, check: () => void) {
  const folders = useFoldersStore(), files = useFilesStore();
  const mapped = new Map<string | null, string | null>([[null, dest]]);
  const copied = [];
  for (const folder of tree.folders) {
    check();
    const { id, snapshot } = await folders.createLocalFolder(folder.name, mapped.get(folder.parent)!,
      { signal, snapshot: folderSnapshot, mode: folder.mode });
    if (!snapshot) changed();
    folderSnapshot = snapshot;
    mapped.set(folder.id, id);
  }
  for (const [index, { meta, name, parent }] of tree.files.entries()) {
    check();
    tree.progress(name, index, 0);
    const source = await tree.read(meta);
    check();
    copied.push(await files.copyToLocal(source, mapped.get(parent)!, folderSnapshot, signal,
      ratio => tree.progress(name, index, ratio)));
  }
  check();
  // The local API publishes individual rows. Confirm every new row is
  // intact in the exact snapshots used for the source catalog commit.
  const snapshot = await localSnapshot();
  check();
  if (folderSnapshot !== snapshot.folder_snapshot || (dest && !folders.folderKeyOf(dest))) changed();
  for (const folder of tree.folders) {
    const node = folders.navigation.get(mapped.get(folder.id)!);
    if (!node || node.name !== folder.name || node.parentId !== mapped.get(folder.parent) ||
        node.mode !== (folder.mode ?? "auto")) changed();
  }
  const rows = new Map(files.files.map(file => [file.id, file]));
  for (const copy of copied) {
    const row = rows.get(copy.id);
    if (!row || !copy.matches(row) || !files.displayNames[row.id]) changed();
  }
  // Local encrypted names cannot have a server-side uniqueness constraint.
  // A concurrent upload may have used the same name after preflight.
  const added = new Set([...mapped.values(), ...copied.map(file => file.id)]);
  added.delete(dest);
  const expected = new Map<string | null, Set<string>>();
  for (const entry of [...tree.folders, ...tree.files]) {
    const parent = mapped.get(entry.parent)!;
    const siblings = expected.get(parent) ?? new Set<string>();
    siblings.add(entry.name);
    expected.set(parent, siblings);
  }
  for (const node of folders.navigation.values()) {
    if (!added.has(node.id) && expected.get(node.parentId)?.has(node.name)) changed();
  }
  for (const file of files.files) {
    const parent = files.fileParents[file.id];
    if (!added.has(file.id) && parent !== undefined && expected.get(parent)?.has(files.displayNames[file.id]!)) changed();
  }
  return snapshot;
}

/** Crossing storage boundaries always creates new ciphertext. Only the
 * guarded final commit may retire the source. Never fall back to an ordinary
 * delete on an older server, cancellation, lost response or stale snapshot. */
export async function moveAcrossLibraries(
  items: MoveItem[], from: string | null, dest: string | null, signal: AbortSignal,
  report: (progress: MoveProgress) => void,
) {
  const mounts = useMountsStore();
  const sameSession = trackSession();
  function check() {
    signal.throwIfAborted();
    if (!sameSession()) throw new DOMException("Account changed", "AbortError");
  }
  check();
  const root = mountRoot(from);
  const expected = [root, mountRoot(dest)].filter((id): id is string => !!id).map(id => mounts.snapshot(id));
  try {
    const local = !root || !isMounted(dest) ? await localSnapshot() : null;
    check();
    await mounts.refresh();
    check();
    if (mounts.loadError || (!root && mounts.unreadable)) changed();
    for (const { library_id, revision } of expected) {
      if (mounts.snapshot(mountId(library_id)).revision !== revision) changed();
    }
    const source = root ? mounts.snapshot(root) : undefined;
    const tree = planMove(items, from, dest, report);
    const target = dest && isMounted(dest)
      ? await mounts.importTree(dest, tree, signal)
      : await copyIntoLocal(tree, dest, local!.folder_snapshot, signal, check);
    check();
    report({ name: "", index: tree.files.length, count: tree.files.length, ratio: 1, finishing: true });
    if (source) {
      await mounts.retireTree(source, tree, target);
    } else {
      if (!local || !("library_id" in target)) changed();
      await filesApi.deleteSelection({
        file_ids: tree.files.map(file => file.meta.id), folder_ids: tree.folders.map(folder => folder.id),
        expected_file_snapshot: local.file_snapshot, expected_folder_snapshot: local.folder_snapshot, destination: target,
      });
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) changed();
    throw e;
  } finally {
    if (sameSession() && !signal.aborted) {
      await Promise.all([mounts.refresh(), !root || !isMounted(dest) ? localSnapshot().catch(() => undefined) : null]);
    }
  }
}
