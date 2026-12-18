import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { ExternalFile, ExternalLibrary } from "./catalog";
import { deleteFileObjects } from "./files";
import { publishUpload } from "./publish";

vi.mock("./files", () => ({ deleteFileObjects: vi.fn().mockResolvedValue(undefined) }));

const library: ExternalLibrary = {
  id: crypto.randomUUID(), revision: 1, config: { name: "Photos", protocol: "webdav", mode: "direct",
    endpoint: "https://photos.example" }, files: [],
};
const entry = { id: "ab".repeat(16) } as ExternalFile;
const concurrent = { id: "cd".repeat(16) } as ExternalFile;
const conflict = new ApiError("Conflict", 409);

function options() {
  return {
    save: vi.fn().mockImplementation(async row => ({ ...row, revision: row.revision + 1 })),
    latest: vi.fn().mockResolvedValue({ ...library, revision: 2, files: [concurrent] }),
    sameSession: () => true, check: vi.fn(),
  };
}

describe("publishing uploaded ciphertext", () => {
  beforeEach(() => vi.clearAllMocks());

  it("preserves another device's files after a competing upload", async () => {
    const ops = options();
    ops.save.mockRejectedValueOnce(conflict);
    const result = await publishUpload(library, entry, ops);
    expect(result).toMatchObject({ revision: 3, files: [concurrent, entry] });
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("keeps the physical location on the entry after a concurrent policy and mount change", async () => {
    const ops = options();
    const config = { ...library.config, mountParentId: crypto.randomUUID(), decoration: {
      flat: true, shape: false, carrier: "raw" as const, meanKiB: 1024, stdKiB: 256,
    } };
    const uploaded = { ...entry, bucketed: true };
    ops.save.mockRejectedValueOnce(conflict);
    ops.latest.mockResolvedValueOnce({ ...library, revision: 2, config, files: [concurrent] });
    const result = await publishUpload(library, uploaded, ops);
    expect(result).toMatchObject({ revision: 3, config, files: [concurrent, uploaded] });
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("discards uploaded chunks for a cancelled or explicitly rejected commit", async () => {
    const ops = options();
    ops.check.mockImplementationOnce(() => { throw new Error("cancelled"); });
    await expect(publishUpload(library, entry, ops)).rejects.toThrow("cancelled");
    ops.save.mockRejectedValueOnce(new ApiError("size limit", 413));
    await expect(publishUpload(library, entry, ops)).rejects.toThrow("size limit");
    expect(deleteFileObjects).toHaveBeenCalledTimes(2);
  });

  it("preserves objects if a lost response leaves commit status unknown", async () => {
    const ops = options();
    ops.save.mockRejectedValueOnce(new ApiError("offline", 0));
    await expect(publishUpload(library, entry, ops)).rejects.toThrow("offline");
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("does not merge into a changed provider destination", async () => {
    const ops = options();
    ops.save.mockRejectedValueOnce(conflict);
    ops.latest.mockResolvedValueOnce({ ...library, revision: 2, config: { ...library.config, endpoint: "https://new.example" } });
    await expect(publishUpload(library, entry, ops)).rejects.toThrow("Conflict");
    expect(ops.save).toHaveBeenCalledTimes(1);
    expect(deleteFileObjects).toHaveBeenCalledOnce();
  });
});

it("never merges an upload into a folder that a concurrent edit removed", async () => {
  const ops = options();
  const folder = { id: "ff".repeat(16), name: "Trip" };
  ops.save.mockRejectedValueOnce(conflict);
  vi.mocked(deleteFileObjects).mockClear();
  await expect(publishUpload({ ...library, folders: [folder] }, { ...entry, parentId: folder.id }, ops)).rejects.toThrow("Conflict");
  expect(ops.save).toHaveBeenCalledTimes(1);
  expect(deleteFileObjects).toHaveBeenCalledOnce();
});
