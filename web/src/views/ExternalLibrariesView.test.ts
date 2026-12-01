import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref, shallowRef } from "vue";
import { i18n } from "@/locales";
import type { ExternalFile, ExternalLibrary } from "@/external/catalog";
import { deleteFileObjects } from "@/external/files";
import ExternalLibrariesView from "./ExternalLibrariesView.vue";

vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({ username: "tester" }) }));
vi.mock("@/composables/useConfirm", () => ({ useConfirm: () => ({ confirm: async () => true }) }));
vi.mock("@/external/files", () => ({ deleteFileObjects: vi.fn() }));

const save = vi.fn();
const libraries = shallowRef<ExternalLibrary[]>([]);
vi.mock("@/composables/useExternalLibraries", () => ({
  useExternalLibraries: () => ({
    libraries, loading: ref(false), loadError: ref(false), unreadable: ref(0), refresh: vi.fn(),
    save, explain: () => "unable to save",
  }),
}));

const file = { id: "cd".repeat(16), name: "a.txt", size: 4, createdAt: "2026-01-01" } as ExternalFile;
const library: ExternalLibrary = { id: crypto.randomUUID(), revision: 1, files: [file],
  config: { name: "Test", protocol: "webdav", mode: "relay", endpoint: "https://example.test" } };

async function clickDelete(retry = false) {
  const page = mount(ExternalLibrariesView, { props: { id: library.id }, global: {
    plugins: [i18n], stubs: { AppHeader: true, RouterLink: true },
  } });
  const action = retry ? "external.finishDelete" : "common.delete";
  await page.findAll("button").find(button => button.text() === i18n.global.t(action))!.trigger("click");
  await flushPromises();
  return page;
}

describe("external file deletion", () => {
  beforeEach(() => {
    libraries.value = [library];
    save.mockReset().mockImplementation(async row => ({ ...row, revision: row.revision + 1 }));
    vi.mocked(deleteFileObjects).mockReset().mockResolvedValue();
  });

  it("persists the deletion marker before deleting, then clears it at the new revision", async () => {
    await clickDelete();
    expect(save.mock.calls.map(([row]) => [row.revision, row.files])).toEqual([
      [1, [{ ...file, deleting: true }]], [2, []],
    ]);
    const transfer = vi.mocked(deleteFileObjects).mock.invocationCallOrder[0]!;
    expect(transfer).toBeGreaterThan(save.mock.invocationCallOrder[0]!);
    expect(transfer).toBeLessThan(save.mock.invocationCallOrder[1]!);
  });

  it("leaves objects intact if persisting the marker fails", async () => {
    save.mockRejectedValueOnce(new Error("revision conflict"));
    const page = await clickDelete();
    expect(page.get('[role="alert"]').text()).toBe("unable to save");
    expect(deleteFileObjects).not.toHaveBeenCalled();
  });

  it("retains a marker after a partial transfer failure and can finish it later", async () => {
    vi.mocked(deleteFileObjects).mockRejectedValueOnce(new Error("provider unavailable"));
    await clickDelete();
    expect(save).toHaveBeenCalledTimes(1);
    libraries.value = [{ ...library, revision: 2, files: [{ ...file, deleting: true }] }];
    save.mockClear();
    await clickDelete(true);
    expect(save.mock.calls.map(([row]) => [row.revision, row.files])).toEqual([[2, []]]);
  });
});
