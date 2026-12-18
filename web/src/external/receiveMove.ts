import { ApiError, trackSession } from "@/api/client";
import type { FileMeta } from "@/api/types";
import { newContentId } from "@/crypto/file";
import type { MoveSource } from "@/crypto/move";
import type { ExternalFile, ExternalLibrary } from "./catalog";
import { deleteFileObjects, uploadFile } from "./files";

export interface MoveTree {
  // Parent folders precede their children. null denotes the selection's parent.
  folders: { id: string; parent: string | null; name: string; mode?: "photos" | "normal" }[];
  files: { meta: FileMeta; parent: string | null; name: string }[];
  read: (meta: FileMeta) => Promise<MoveSource>;
  progress: (name: string, index: number, ratio: number) => void;
}

/** All objects must pass read-back before publishing the entire batch in one
 * catalog revision. A conflict never merges into an unknown destination. */
export async function receiveMove(
  original: ExternalLibrary, parentId: string | undefined, tree: MoveTree,
  signal: AbortSignal, check: () => void, save: (next: ExternalLibrary) => Promise<ExternalLibrary>,
) {
  const sameSession = trackSession();
  const parents = new Map<string | null, string | undefined>([[null, parentId]]);
  const folders = [...(original.folders ?? [])];
  for (const folder of tree.folders) {
    const id = newContentId();
    folders.push({ id, name: folder.name, parentId: parents.get(folder.parent), viewMode: folder.mode });
    parents.set(folder.id, id);
  }
  const draft = { ...original, folders };
  const staged: ExternalFile[] = [];
  let uncommitted = true;
  try {
    for (const [index, { meta, parent, name }] of tree.files.entries()) {
      check();
      tree.progress(name, index, 0);
      const source = await tree.read(meta);
      check();
      staged.push(await uploadFile(draft, source, signal, ratio => tree.progress(name, index, ratio), parents.get(parent)));
    }
    check();
    uncommitted = false;
    return await save({ ...draft, files: [...original.files, ...staged] });
  } catch (e) {
    // A lost response can mean the publish succeeded. Never reclaim an
    // object in that case, even if the view was closed during the request.
    if (uncommitted || (e instanceof ApiError && [400, 404, 409, 413, 422].includes(e.status))) {
      const timeout = AbortSignal.timeout(10_000);
      for (const file of staged) {
        if (!sameSession() || timeout.aborted) break;
        await deleteFileObjects(original, file, timeout).catch(() => undefined);
      }
    }
    throw e;
  }
}
