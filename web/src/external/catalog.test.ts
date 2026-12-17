import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "@/api/client";
import { decrypt, encrypt } from "@/crypto/symmetric";
import { fromBase64, toBase64 } from "@/crypto/file";
import { listLibraries, openLibrary, removeLibrary, saveLibrary, type ExternalLibrary } from "./catalog";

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

  it("prevents removal while objects or deletion markers are present", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(removeLibrary({ ...library, files: [{ deleting: true } as never] })).rejects.toThrow("contains files");
    expect(fetch).not.toHaveBeenCalled();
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

  it("seals logical folders, object maps and independent future settings in a v2 catalog", async () => {
    const decoration = { shape: true, carrier: "avi" as const, meanKiB: 512, stdKiB: 128 };
    const source = { ...library, folders: [nested, folder], files: [file], config: { ...library.config, decoration } };
    const put = vi.spyOn(http, "put").mockResolvedValue(Response.json({ revision: 7 }));
    const updated = await saveLibrary(key, source);
    const body = put.mock.calls[0]![1] as { nonce: string; ciphertext: string };
    expect(JSON.stringify(body)).not.toContain(folder.name);
    const row = { ...body, id: library.id, revision: 7 };
    const aad = new TextEncoder().encode(`dragonfox.external.v1:${library.id}`);
    const plain = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), aad);
    expect(JSON.parse(new TextDecoder().decode(plain)).version).toBe(2);
    await expect(openLibrary(key, row)).resolves.toEqual(updated);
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
      expect(catalog.version).toBe(3);
      await expect(openLibrary(key, row)).resolves.toEqual(updated);
      for (const version of [1, 2]) {
        const invalid = await encrypt(key, new TextEncoder().encode(JSON.stringify({ ...catalog, version })), aad);
        await expect(openLibrary(key, {
          ...row, nonce: toBase64(invalid.iv), ciphertext: toBase64(invalid.ciphertext),
        })).rejects.toThrow("v3");
      }
    }
  });

  it("requires v4 only while the library has custom size limits", async () => {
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
      expect(catalog.version).toBe(expected);
      await expect(openLibrary(key, row)).resolves.toEqual(updated);
      if (expected === 4) {
        const old = await encrypt(key, new TextEncoder().encode(JSON.stringify({ ...catalog, version: 3 })), aad);
        await expect(openLibrary(key, {
          ...row, nonce: toBase64(old.iv), ciphertext: toBase64(old.ciphertext),
        })).rejects.toThrow("v4");
      }
    }
  });

  it("rejects orphaned files, cycles, invalid layouts and removal of folders", async () => {
    const put = vi.spyOn(http, "put");
    await expect(saveLibrary(key, { ...library, files: [file] })).rejects.toThrow("tree");
    await expect(saveLibrary(key, { ...library, folders: [nested, { ...folder, parentId: nested.id }] })).rejects.toThrow("tree");
    await expect(saveLibrary(key, { ...library, folders: [folder, nested],
      files: [{ ...file, layout: { ...file.layout, targets: [65536] } }] })).rejects.toThrow("Incomplete");
    expect(put).not.toHaveBeenCalled();
    await expect(removeLibrary({ ...library, folders: [folder] })).rejects.toThrow("folders");
  });
});
