import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "@/api/client";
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
