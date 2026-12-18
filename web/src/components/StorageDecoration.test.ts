import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref, shallowRef } from "vue";
import { i18n } from "@/locales";
import { http } from "@/api/client";
import { defaultPolicy } from "@/storage/decoration";
import type { ExternalLibrary } from "@/external/catalog";
import ExternalLibrarySettings from "./ExternalLibrarySettings.vue";
import LocalStorageSettings from "./LocalStorageSettings.vue";

vi.mock("@/api/client", () => ({ http: { get: vi.fn(), put: vi.fn() }, trackSession: () => () => true }));
vi.mock("@/stores/folders", () => ({ useFoldersStore: () => ({ folders: [], loadTree: vi.fn() }) }));
vi.mock("@/external/transport", async (original) => ({
  ...await original<typeof import("@/external/transport")>(), testConnection: vi.fn().mockResolvedValue(undefined),
}));
const save = vi.fn();
const libraries = shallowRef<ExternalLibrary[]>([]);
vi.mock("@/composables/useExternalLibraries", () => ({
  useExternalLibraries: () => ({
    libraries, loading: ref(false), loadError: ref(false), unreadable: ref(0), refresh: vi.fn(),
    save, explain: () => "unable to save",
  }),
}));

const global = {
  plugins: [i18n],
  stubs: { RouterLink: true, DfModal: { template: "<div><slot /></div>" } },
};
const t = i18n.global.t;
const endpoint = "/api/storage-decoration";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(http.get).mockResolvedValue(defaultPolicy());
  vi.mocked(http.put).mockImplementation(async (_, policy) => policy);
});

describe("local storage decoration", () => {
  it("defaults to hash buckets, saves a flat-only policy and restores bucketed storage on reset", async () => {
    vi.mocked(http.get).mockResolvedValue({ shape: false, meanKiB: 1024, stdKiB: 256, carrier: "raw" });
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    const flat = page.get<HTMLInputElement>('[name=flat][role=switch]');
    expect(flat.element.checked).toBe(false);
    await flat.setValue(true);
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(http.put).toHaveBeenCalledWith(endpoint, { ...defaultPolicy(), flat: true });
    expect(flat.element.checked).toBe(true);
    await page.findAll("button").find(b => b.text() === t("decoration.reset"))!.trigger("click");
    expect(flat.element.checked).toBe(false);
    await page.get("form").trigger("submit");
    expect(http.put).toHaveBeenLastCalledWith(endpoint, defaultPolicy());
  });

  it("loads legacy limits, rescales the graph and persists both bounds", async () => {
    vi.mocked(http.get).mockResolvedValue({ shape: true, carrier: "png", meanKiB: 1024, stdKiB: 256 });
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    const min = page.get<HTMLInputElement>("[name=minKiB]");
    const max = page.get<HTMLInputElement>("[name=maxKiB]");
    expect([min.element.value, max.element.value]).toEqual(["64", "4096"]);
    const graph = () => page.get('svg[role=img]');
    const initial = graph().get("path[fill=none]").attributes("d");
    await min.setValue(512);
    await max.setValue(1536);
    expect(graph().get("path[fill=none]").attributes("d")).not.toBe(initial);
    expect(graph().get("line").attributes("x1")).toBe("240");
    expect(graph().attributes("aria-label")).toContain("1536");
    expect(page.get("figure").text()).toContain("512 KiB");
    expect(page.get("figure").text()).toContain("1536 KiB");
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(http.put).toHaveBeenCalledWith(endpoint, {
      ...defaultPolicy(), shape: true, carrier: "png", minKiB: 512, maxKiB: 1536,
    });
    await page.findAll("button").find(b => b.text() === t("decoration.reset"))!.trigger("click");
    await page.get("[name=shape]").setValue(true);
    expect(page.get<HTMLInputElement>("[name=minKiB]").element.value).toBe("64");
    expect(page.get<HTMLInputElement>("[name=maxKiB]").element.value).toBe("4096");
  });

  it("blocks invalid ranges, identifies media that cannot fit and supports one raw size", async () => {
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    await page.get("[name=shape]").setValue(true);
    await page.get("[name=maxKiB]").setValue(65);
    expect(page.get('[role=alert]').text()).toBe(t("decoration.invalid"));
    await page.get("[name=meanKiB]").setValue(64);
    await page.get('input[value="avi"]').setValue(true);
    expect(page.get('[role=alert]').text()).toBe(t("decoration.tooNarrow"));
    expect(page.get('button[type=submit]').attributes("disabled")).toBeDefined();
    await page.get("form").trigger("submit");
    expect(http.put).not.toHaveBeenCalled();
    await page.get('input[value="raw"]').setValue(true);
    await page.get("[name=maxKiB]").setValue(64);
    expect(page.get("figure").text()).toContain(t("decoration.fixed"));
    expect(page.get("figure").html()).not.toMatch(/NaN|Infinity/);
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(http.put).toHaveBeenCalledWith(endpoint, expect.objectContaining({ minKiB: 64, maxKiB: 64 }));
  });

  it("shows the full-object payload share on every option and clears density when turned off", async () => {
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    const labels = () => page.findAll('input[type="radio"]').map(input =>
      input.element.closest("label")?.textContent?.match(/[≈>]?\d+(?:\.\d+)?%/)?.[0]);
    expect(labels()).toEqual(["100%", "≈50.0%", "≈50.0%", "≈50.0%", "≈49.9%"]);
    expect(page.find("[name=dense]").exists()).toBe(false);
    await page.get('input[value="png"]').setValue(true);
    await page.get("[name=dense]").setValue(true);
    expect(labels()).toEqual(["100%", "≈99.9%", ">99.9%", ">99.9%", "≈99.9%"]);
    await page.get("[name=shape]").setValue(true);
    await page.get("[name=meanKiB]").setValue(64);
    expect(labels()).toEqual(["100%", "≈99.7%", "≈99.9%", "≈99.4%", "≈98.1%"]);
    await page.get('input[value="pdf"]').setValue(true);
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(http.put).toHaveBeenCalledWith(endpoint,
      { ...defaultPolicy(), shape: true, meanKiB: 64, carrier: "pdf", dense: true });
    await page.get('input[value="raw"]').setValue(true);
    expect(page.find("[name=dense]").exists()).toBe(false);
    expect(labels()).toEqual(["100%", "≈49.8%", "≈50.0%", "≈49.7%", "≈49.0%"]);
    await page.get("form").trigger("submit");
    expect(http.put).toHaveBeenLastCalledWith(endpoint,
      { ...defaultPolicy(), shape: true, meanKiB: 64, carrier: "raw" });
  });

  it("round-trips a saved dense policy and handles an incomplete target while editing", async () => {
    vi.mocked(http.get).mockResolvedValue({ ...defaultPolicy(), shape: true, carrier: "avi", dense: true });
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    expect(page.get<HTMLInputElement>("[name=dense]").element.checked).toBe(true);
    await page.get("[name=meanKiB]").setValue("");
    expect(page.text()).toContain(t("decoration.invalid"));
    expect(page.text()).not.toContain("NaN");
    await page.get("[name=shape]").setValue(false);
    await page.get("[name=dense]").setValue(false);
    await page.get("form").trigger("submit");
    expect(http.put).toHaveBeenCalledWith(endpoint, { ...defaultPolicy(), carrier: "avi" });
  });

  it("previews density, handles a zero spread, and saves the account policy", async () => {
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    expect(http.get).toHaveBeenCalledWith(endpoint);
    expect(page.find('svg[role="img"]').exists()).toBe(false);
    expect(page.get<HTMLInputElement>("[name=flat]").element.checked).toBe(false);
    expect(page.text()).toContain(t("decoration.localLayout"));
    await page.get("[name=shape]").setValue(true);
    const plot = () => page.get('svg[role="img"] path[fill="none"]').attributes("d");
    const initial = plot();
    await page.get("[name=meanKiB]").setValue(4000);
    expect(plot()).not.toBe(initial);
    await page.get("[name=stdKiB]").setValue(0);
    expect(page.text()).toContain(t("decoration.zero"));
    expect(page.get('svg[role="img"]').html()).not.toMatch(/Infinity|NaN/);
    expect(page.findAll('input[type="radio"]').map(el => el.attributes("value"))).toEqual(["raw", "png", "bmp", "avi", "pdf"]);
    await page.get('input[value="png"]').setValue(true);
    expect(page.text()).toContain(t("decoration.rounding"));
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(http.put).toHaveBeenCalledWith(endpoint,
      { ...defaultPolicy(), shape: true, meanKiB: 4000, stdKiB: 0, carrier: "png" });
    await page.findAll("button").find(b => b.text() === t("decoration.reset"))!.trigger("click");
    await page.get("form").trigger("submit");
    expect(http.put).toHaveBeenLastCalledWith(endpoint, defaultPolicy());
  });

  it("only allows editing after a successful load and blocks invalid settings", async () => {
    vi.mocked(http.get).mockRejectedValueOnce(new Error("network"));
    const page = mount(LocalStorageSettings, { global });
    await flushPromises();
    expect(page.find("form").exists()).toBe(false);
    await page.get("button").trigger("click");
    await flushPromises();
    await page.get("[name=shape]").setValue(true);
    await page.get("[name=stdKiB]").setValue(-1);
    expect(page.get('[role="alert"]').text()).toBe(t("decoration.invalid"));
    await page.get("form").trigger("submit");
    expect(http.put).not.toHaveBeenCalled();
    // Invalid hidden inputs do not prevent saving when shaping is switched off.
    await page.get("[name=shape]").setValue(false);
    await page.get("form").trigger("submit");
    expect(http.put).toHaveBeenCalledWith(endpoint, defaultPolicy());
  });
});

describe("external storage decoration", () => {
  it("does not add a layout policy to a new library when decoration is off", async () => {
    libraries.value = [];
    const page = mount(ExternalLibrarySettings, { global });
    await page.get("button").trigger("click");
    await page.get("input[maxlength='200']").setValue("Archive");
    await page.get("input[type=url]").setValue("https://example.test/dav/");
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].config.decoration).toBeUndefined();
    expect(save.mock.calls[0][0].config).not.toHaveProperty("mountParentId");
  });

  it("allows a flat external layout without shaping or a carrier", async () => {
    libraries.value = [];
    const page = mount(ExternalLibrarySettings, { global });
    await page.get("button").trigger("click");
    await page.get("input[maxlength='200']").setValue("Archive");
    await page.get("input[type=url]").setValue("https://example.test/dav/");
    expect(page.text()).toContain(t("external.webdavBuckets"));
    await page.get("[name=flat]").setValue(true);
    expect(page.text()).not.toContain(t("external.webdavBuckets"));
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(save.mock.calls[0][0].config.decoration).toEqual({ ...defaultPolicy(), flat: true });
  });

  it("edits a draft without altering the live catalog and keeps folders intact", async () => {
    const decoration = { shape: false, meanKiB: 1024, stdKiB: 256, carrier: "bmp" as const };
    const library: ExternalLibrary = {
      id: crypto.randomUUID(), revision: 3, files: [], folders: [{ id: "ab".repeat(16), name: "summer" }],
      config: { name: "Backup", mode: "direct", protocol: "webdav", endpoint: "https://storage.test/", decoration },
    };
    libraries.value = [library];
    const page = mount(ExternalLibrarySettings, { global });
    expect(page.findAll("button").find(b => b.text() === t("external.remove"))!.attributes("disabled")).toBeDefined();
    await page.findAll("button").find(b => b.text() === t("drive.edit"))!.trigger("click");
    expect(page.get<HTMLInputElement>("[name=flat]").element.checked).toBe(false);
    expect(page.text()).toContain(t("decoration.externalLayout"));
    expect(page.get<HTMLInputElement>('input[value="bmp"]').element.checked).toBe(true);
    await page.get("[name=shape]").setValue(true);
    expect(page.get<HTMLInputElement>("[name=maxKiB]").element.value).toBe("4096");
    await page.get("[name=minKiB]").setValue(512);
    await page.get("[name=maxKiB]").setValue(1536);
    expect(page.text()).toContain(t("decoration.upgrade"));
    await page.get('input[value="png"]').setValue(true);
    expect(decoration.carrier).toBe("bmp");
    expect(decoration.shape).toBe(false);
    await page.get("form").trigger("submit");
    await flushPromises();
    expect(save).toHaveBeenCalledWith({
      ...library, config: { ...library.config, decoration: {
        ...defaultPolicy(), ...decoration, shape: true, carrier: "png", minKiB: 512, maxKiB: 1536,
      } },
    });
  });
});
