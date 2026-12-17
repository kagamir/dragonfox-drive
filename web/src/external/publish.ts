import { ApiError } from "@/api/client";
import type { ExternalConfig, ExternalFile, ExternalLibrary } from "./catalog";
import { deleteFileObjects } from "./files";

interface PublishOptions {
  save: (library: ExternalLibrary) => Promise<ExternalLibrary>;
  latest: (id: string) => Promise<ExternalLibrary | undefined>;
  check: () => void;
  sameSession: () => boolean;
}

const destinationFields: (keyof ExternalConfig)[] = [
  "protocol", "endpoint", "bucket", "prefix", "region", "username", "password", "accessKeyId", "secretAccessKey",
];

/** Merge an independent upload with one concurrent catalog edit. A lost
 * response may be a committed record, so only clean up definite noncommits. */
export async function publishUpload(
  original: ExternalLibrary, entry: ExternalFile, options: PublishOptions,
): Promise<ExternalLibrary> {
  let library = original;
  let knownUnpublished = true;
  try {
    for (let attempt = 0; ; attempt++) {
      options.check();
      knownUnpublished = false;
      try {
        return await options.save({ ...library, files: [...library.files, entry] });
      } catch (e) {
        if (!(e instanceof ApiError) || ![404, 409, 413].includes(e.status)) throw e;
        knownUnpublished = true;
        if (e.status !== 409 || attempt > 0) throw e;
        options.check();
        const fresh = await options.latest(library.id);
        if (fresh?.files.some(f => f.id === entry.id)) {
          knownUnpublished = false;
          throw e;
        }
        // Never publish an orphan if someone removed the destination folder
        // during the upload. The original provider still owns the cleanup.
        if (!fresh || (entry.parentId && !fresh.folders?.some(folder => folder.id === entry.parentId)) ||
            destinationFields.some(field => (fresh.config[field] ?? "") !== (original.config[field] ?? ""))) throw e;
        library = fresh;
      }
    }
  } catch (e) {
    if (knownUnpublished && options.sameSession()) {
      // The navigation that cancelled the upload may already have aborted its signal.
      await deleteFileObjects(original, entry, AbortSignal.timeout(10_000)).catch(() => undefined);
    }
    throw e;
  }
}
