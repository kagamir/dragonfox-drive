import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "@/api/client";
import { decrypt, encrypt } from "@/crypto/symmetric";
import { fromBase64, toBase64 } from "@/crypto/file";
import { listLibraries, openLibrary, removeLibrary, saveLibrary, setDisconnected, type ExternalLibrary } from "./catalog";

const library: ExternalLibrary = {
  id: "80cbfde0-a7c0-40c8-9c70-4706edf029d4", revision: 6,
  config: { name: "Private", protocol: "webdav", mode: "relay", endpoint: "https://drive.example",
    username: "secret-user", password: "secret-pass" }, files: [],
};

afterEach(() => vi.restoreAllMocks());

describe("account library catalog", () => {
  it("seals all settings and binds the record to its account key and library ID", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const put = vi.spyOn(http, "put").mockResolvedValue(Response.json({ revision: 7 }));
    const updated = await saveLibrary(key, library);
    const [path, body] = put.mock.calls[0]!;
    expect(path).toEqual(`/api/external-libraries/${library.id}`);
    const payload = body as { nonce: string; ciphertext: string; expected_revision: number };
    expect(Object.keys(payload).sort()).toEqual(["ciphertext", "expected_revision", "nonce"]);
    expect(payload.expected_revision).toBe(6);
    expect(JSON.stringify(payload)).not.toContain("secret");
    const row = { ...payload, id: library.id, revision: 7 };
    expect(await openLibrary(key, row)).toEqual(updated);
    await expect(openLibrary(key, { ...row, id: crypto.randomUUID() })).rejects.toThrow();
    await expect(openLibrary(crypto.getRandomValues(new Uint8Array(32)), row)).rejects.toThrow();

    vi.spyOn(http, "get").mockResolvedValue([row, { ...row, id: crypto.randomUUID() }]);
    await expect(listLibraries(key)).resolves.toEqual({ libraries: [updated], unreadable: 1 });
  });

  it("only includes disconnected catalogs in settings and prevents writing them", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const put = vi.spyOn(http, "put").mockResolvedValue(Response.json({ revision: 7 }));
    const updated = await saveLibrary(key, library);
    const payload = put.mock.calls[0]![1] as { nonce: string; ciphertext: string };
    const row = { ...payload, id: library.id, revision: 8, disconnected: true };
    const get = vi.spyOn(http, "get").mockResolvedValue([row]);
    await expect(listLibraries(key)).resolves.toEqual({ libraries: [], unreadable: 0 });
    expect(get).toHaveBeenLastCalledWith("/api/external-libraries");
    const disconnected = { ...updated, disconnected: true, revision: 8 };
    await expect(listLibraries(key, true)).resolves.toEqual({ libraries: [disconnected], unreadable: 0 });
    expect(get).toHaveBeenLastCalledWith("/api/external-libraries?include_disconnected=true");
    await expect(saveLibrary(key, disconnected)).rejects.toThrow("disconnected");
    expect(put).toHaveBeenCalledTimes(1);
    await expect(openLibrary(key, { ...row, disconnected: "false" as never })).rejects.toThrow();
  });

  it("changes only the connection state and never falls back to deletion on failure", async () => {
    const remove = vi.spyOn(http, "delete");
    const patch = vi.spyOn(http, "patch")
      .mockResolvedValueOnce({ revision: 7, disconnected: true })
      .mockResolvedValueOnce({ revision: 8, disconnected: false })
      .mockResolvedValueOnce({ revision: 9, disconnected: false })
      .mockRejectedValueOnce(new Error("Unsupported"));
    const detached = await setDisconnected(library, true);
    expect(detached).toEqual({ ...library, revision: 7, disconnected: true });
    const connected = await setDisconnected(detached, false);
    expect(connected).toEqual({ ...library, revision: 8, disconnected: false });
    const path = `/api/external-libraries/${library.id}`;
    expect(patch.mock.calls).toEqual([
      [path, { expected_revision: 6, disconnected: true }],
      [path, { expected_revision: 7, disconnected: false }],
    ]);
    await expect(setDisconnected(connected, true)).rejects.toThrow("Unexpected");
    await expect(setDisconnected(connected, true)).rejects.toThrow("Unsupported");
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("encrypted external tree", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const folder = { id: "ef".repeat(16), name: "Secret Documents" };
  const nested = { id: "cd".repeat(16), name: "Travel", parentId: folder.id };
  const file = {
    id: "aa".repeat(16), parentId: nested.id, name: "photo.png", mime: "image/png", size: 35_000,
    key: btoa("X".repeat(32)), iv: btoa("Y".repeat(12)), createdAt: "2026-12-17",
    layout: { carrier: "pdf" as const, targets: [65536, 65536] },
  };

  it("seals the mount, views, mixed layouts and future upload policy in a v5 catalog", async () => {
    const decoration = { shape: true, carrier: "avi" as const, meanKiB: 512, stdKiB: 128, flat: true };
    const config = { ...library.config, decoration, mountParentId: crypto.randomUUID(), viewMode: "normal" as const };
    const source: ExternalLibrary = { ...library, folders: [{ ...nested, viewMode: "photos" }, folder],
      files: [file, { ...file, id: "bc".repeat(16), bucketed: true, deleting: true }], config };
    const put = vi.spyOn(http, "put").mockResolvedValue(Response.json({ revision: 7 }));
    const updated = await saveLibrary(key, source);
    const body = put.mock.calls[0]![1] as { nonce: string; ciphertext: string };
    expect(JSON.stringify(body)).not.toContain(folder.name);
    expect(JSON.stringify(body)).not.toContain(config.mountParentId);
    const row = { ...body, id: library.id, revision: 7 };
    const aad = new TextEncoder().encode(`dragonfox.external.v1:${library.id}`);
    const plain = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), aad);
    expect(JSON.parse(new TextDecoder().decode(plain)).version).toBe(5);
    await expect(openLibrary(key, row)).resolves.toEqual(updated);
  });

  it("rejects malformed layout flags, mount IDs and view modes before publishing", async () => {
    const put = vi.spyOn(http, "put");
    for (const mountParentId of [null, "", 1, folder.id, "../folder", library.id.toUpperCase()]) {
      await expect(saveLibrary(key, { ...library, config: { ...library.config, mountParentId: mountParentId as string } }))
        .rejects.toThrow("mount");
    }
    for (const bucketed of [null, 0, "false"]) {
      await expect(saveLibrary(key, { ...library, files: [{ ...file, parentId: undefined, bucketed: bucketed as boolean }] }))
        .rejects.toThrow("bucket");
    }
    await expect(saveLibrary(key, { ...library, config: { ...library.config, viewMode: "grid" as never } })).rejects.toThrow("view mode");
    await expect(saveLibrary(key, { ...library, folders: [{ ...folder, viewMode: null as never }] })).rejects.toThrow("view mode");
    expect(put).not.toHaveBeenCalled();
  });

  it("forbids v5 mount and directory fields in catalogs readable by older writers", async () => {
    const aad = new TextEncoder().encode(`dragonfox.external.v1:${library.id}`);
    const config = library.config;
    for (const change of [
      { config: { ...config, mountParentId: crypto.randomUUID() } },
      { config: { ...config, decoration: { carrier: "raw", shape: false, meanKiB: 512, stdKiB: 0, flat: false } } },
      { files: [{ ...file, parentId: undefined, bucketed: true }] },
    ]) {
      const bytes = new TextEncoder().encode(JSON.stringify({ version: 4, config, files: [], ...change }));
      const invalid = await encrypt(key, bytes, aad);
      await expect(openLibrary(key, {
        id: library.id, revision: 7, nonce: toBase64(invalid.iv), ciphertext: toBase64(invalid.ciphertext),
      })).rejects.toThrow("v5");
    }
  });

  it("requires v3 for a dense policy or any dense file, even during deletion", async () => {
    const put = vi.spyOn(http, "put");
    const aad = new TextEncoder().encode(`dragonfox.external.v1:${library.id}`);
    const decoration = { shape: false, carrier: "png" as const, meanKiB: 512, stdKiB: 0, dense: true };
    const denseFile = { ...file, deleting: true, layout: { ...file.layout, dense: true, targets: [65536] } };
    for (const source of [
      { ...library, config: { ...library.config, decoration } },
      { ...library, folders: [nested, folder], files: [denseFile] },
    ]) {
      put.mockResolvedValueOnce(Response.json({ revision: 7 }));
      const updated = await saveLibrary(key, source);
      const body = put.mock.calls.at(-1)![1] as { nonce: string; ciphertext: string };
      const row = { ...body, id: library.id, revision: 7 };
      const plain = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), aad);
      const catalog = JSON.parse(new TextDecoder().decode(plain));
      expect(catalog.version).toBe(5);
      await expect(openLibrary(key, row)).resolves.toEqual(updated);
      for (const version of [1, 2]) {
        const invalid = await encrypt(key, new TextEncoder().encode(JSON.stringify({ ...catalog, version })), aad);
        await expect(openLibrary(key, {
          ...row, nonce: toBase64(invalid.iv), ciphertext: toBase64(invalid.ciphertext),
        })).rejects.toThrow("v3");
      }
    }
  });

  it("retains the v4 minimum for custom bounds when reading older catalogs", async () => {
    const put = vi.spyOn(http, "put");
    const aad = new TextEncoder().encode(`dragonfox.external.v1:${library.id}`);
    const defaults = { shape: true, meanKiB: 1024, stdKiB: 256, carrier: "png" as const, minKiB: 64, maxKiB: 4096 };
    for (const [change, expected] of [
      [{ minKiB: 512 }, 4], [{ maxKiB: 1536, dense: true }, 4], [{ dense: true }, 3], [{}, 2],
    ] as const) {
      const config = { ...library.config, decoration: { ...defaults, ...change } };
      put.mockResolvedValueOnce(Response.json({ revision: 7 }));
      const updated = await saveLibrary(key, { ...library, config });
      const body = put.mock.calls.at(-1)![1] as { nonce: string; ciphertext: string };
      const row = { ...body, id: library.id, revision: 7 };
      const plain = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), aad);
      const catalog = JSON.parse(new TextDecoder().decode(plain));
      expect(catalog.version).toBe(5);
      await expect(openLibrary(key, row)).resolves.toEqual(updated);
      const legacy = await encrypt(key, new TextEncoder().encode(JSON.stringify({ ...catalog, version: expected })), aad);
      await expect(openLibrary(key, {
        ...row, nonce: toBase64(legacy.iv), ciphertext: toBase64(legacy.ciphertext),
      })).resolves.toEqual(updated);
      if (expected === 4) {
        const old = await encrypt(key, new TextEncoder().encode(JSON.stringify({ ...catalog, version: 3 })), aad);
        await expect(openLibrary(key, {
          ...row, nonce: toBase64(old.iv), ciphertext: toBase64(old.ciphertext),
        })).rejects.toThrow("v4");
      }
    }
  });

  it.each([false, true])("retires a nonempty index by revision, disconnected=%s", async disconnected => {
    const remove = vi.spyOn(http, "delete").mockResolvedValue(undefined);
    const source = { ...library, folders: [folder, nested], files: [file, { ...file, id: "bc".repeat(16), deleting: true }], disconnected };
    await removeLibrary(source);
    expect(remove).toHaveBeenCalledWith(`/api/external-libraries/${library.id}?revision=6`);
    await expect(removeLibrary({ ...source, revision: 0 })).rejects.toThrow("revision");
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("rejects orphaned files, cycles and invalid layouts", async () => {
    const put = vi.spyOn(http, "put");
    await expect(saveLibrary(key, { ...library, files: [file] })).rejects.toThrow("tree");
    await expect(saveLibrary(key, { ...library, folders: [nested, { ...folder, parentId: nested.id }] })).rejects.toThrow("tree");
    await expect(saveLibrary(key, { ...library, folders: [folder, nested],
      files: [{ ...file, layout: { ...file.layout, targets: [65536] } }] })).rejects.toThrow("Incomplete");
    expect(put).not.toHaveBeenCalled();
  });
});
