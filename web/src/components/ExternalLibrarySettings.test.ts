import { beforeEach, expect, it, vi } from "vitest";
import { flushPromises, mount, RouterLinkStub } from "@vue/test-utils";
import { ApiError } from "@/api/client";
import { listLibraries, saveLibrary, type ExternalLibrary } from "@/external/catalog";
import { StorageError, testConnection } from "@/external/transport";
import { i18n } from "@/locales";
import ExternalLibrarySettings from "./ExternalLibrarySettings.vue";

vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({ masterKey: new Uint8Array(32) }) }));
vi.mock("@/stores/folders", () => ({ useFoldersStore: () => local }));
vi.mock("@/external/catalog", () => ({ listLibraries: vi.fn(), saveLibrary: vi.fn() }));
vi.mock("@/external/transport", async (original) => ({
  ...await original<typeof import("@/external/transport")>(), testConnection: vi.fn(),
}));

const t = i18n.global.t;
const parent = crypto.randomUUID();
const child = crypto.randomUUID();
const local = {
  folders: [{ id: child, name: "Summer", parentId: parent }, { id: parent, name: "Photos", parentId: null }],
  loadTree: vi.fn(), error: null as string | null,
};
const library: ExternalLibrary = {
  id: crypto.randomUUID(), files: [], revision: 1,
  config: { name: "Media", protocol: "webdav", mode: "direct", endpoint: "https://example.test/dav/" },
};

beforeEach(() => {
  vi.resetAllMocks();
  local.error = null;
  vi.mocked(testConnection).mockResolvedValue(undefined);
  vi.mocked(saveLibrary).mockResolvedValue(library);
});

async function editor(edit = false, entry = library) {
  vi.mocked(listLibraries).mockResolvedValue({ libraries: edit ? [entry] : [], unreadable: 0 });
  const page = mount(ExternalLibrarySettings, { global: {
    plugins: [i18n], stubs: { RouterLink: RouterLinkStub, DfModal: { template: "<div><slot /></div>" } },
  } });
  await flushPromises();
  const button = (key: string) => page.findAll("button").find(b => b.text() === t(key))!;
  await button(edit ? "drive.edit" : "external.add").trigger("click");
  const name = page.get("input[maxlength]");
  if (!edit) {
    await name.setValue(library.config.name);
    await page.get("input[type=url]").setValue(library.config.endpoint);
  }
  const test = async () => {
    await button("external.testConnection").trigger("click");
    await flushPromises();
  };
  const submit = async () => {
    await page.get("form").trigger("submit");
    await flushPromises();
  };
  return { page, name, test, submit };
}

it("mounts an existing non-empty library beneath a local folder without testing the provider", async () => {
  const entry: ExternalLibrary = {
    ...library, folders: [{ id: "a".repeat(32), name: "Archive" }], config: { ...library.config, viewMode: "photos" },
  };
  const { page, submit } = await editor(true, entry);
  expect(local.loadTree).toHaveBeenCalledOnce();
  expect(page.getComponent(RouterLinkStub).props("to")).toEqual({ name: "drive", query: { mount: entry.id } });
  expect(page.get("input[type=url]").attributes("disabled")).toBeDefined();
  const picker = page.get<HTMLSelectElement>("select[name=mountParentId]");
  expect(picker.element.value).toBe("");
  expect(picker.element.disabled).toBe(false);
  expect(picker.findAll("option").map(o => o.text())).toEqual([
    `${t("drive.myFiles")} (${t("drive.root")})`, `${t("drive.myFiles")} / Photos`, `${t("drive.myFiles")} / Photos / Summer`,
  ]);
  await picker.setValue(child);
  expect(entry.config.mountParentId).toBeUndefined();
  await submit();
  expect(testConnection).not.toHaveBeenCalled();
  expect(vi.mocked(saveLibrary).mock.calls[0]![1]).toEqual({
    ...entry, config: { ...entry.config, mountParentId: child },
  });
});

it("shows the saved mount and can move it back to the root by omitting the folder ID", async () => {
  const { page, submit } = await editor(true, { ...library, config: { ...library.config, mountParentId: child } });
  const picker = page.get<HTMLSelectElement>("select[name=mountParentId]");
  expect(picker.element.value).toBe(child);
  expect(page.get("li").text()).toContain(`${t("drive.myFiles")} / Photos / Summer / Media`);
  await picker.setValue("");
  await submit();
  expect(testConnection).not.toHaveBeenCalled();
  expect(vi.mocked(saveLibrary).mock.calls[0]![1].config).not.toHaveProperty("mountParentId");
});

it("allows a mount-only edit for an offline S3 library using the default region", async () => {
  const entry: ExternalLibrary = {
    ...library, config: { ...library.config, protocol: "s3", bucket: "media", accessKeyId: "id", secretAccessKey: "key" },
  };
  const { page, test, submit } = await editor(true, entry);
  expect(page.text()).not.toContain(t("external.webdavBuckets"));
  vi.mocked(testConnection).mockRejectedValue(new StorageError("network", "PUT"));
  await test();
  expect(page.get("[role=alert]").text()).toContain(t("external.storage.network"));
  await page.get("select[name=mountParentId]").setValue(parent);
  await submit();
  expect(testConnection).toHaveBeenCalledOnce();
  expect(vi.mocked(saveLibrary).mock.calls[0]![1].config.mountParentId).toBe(parent);
});

it("identifies a deleted mount parent and lets the user pick a new one", async () => {
  const entry = { ...library, config: { ...library.config, mountParentId: crypto.randomUUID() } };
  const { page, submit } = await editor(true, entry);
  expect(page.get("li").text()).toContain(`${t("drive.myFiles")} / Media`);
  expect(page.get("select[name=mountParentId] option:disabled").text()).toBe(t("external.mountFallback"));
  await page.get("select[name=mountParentId]").setValue(parent);
  await submit();
  expect(vi.mocked(saveLibrary).mock.calls[0]![1].config.mountParentId).toBe(parent);
});

it("preserves the saved mount if local folders fail to load", async () => {
  const mountParentId = crypto.randomUUID();
  local.error = "network";
  const { page, name, submit } = await editor(true, { ...library, config: { ...library.config, mountParentId } });
  expect(page.get("select[name=mountParentId]").attributes("disabled")).toBeDefined();
  expect(page.text()).toContain(t("external.mountLoadFailed"));
  await name.setValue("New name");
  await submit();
  expect(vi.mocked(saveLibrary).mock.calls[0]![1].config.mountParentId).toBe(mountParentId);
});

it("checks an unsaved draft without saving, then reuses success for the same connection", async () => {
  const { page, name, test, submit } = await editor();
  await name.setValue("");
  await test();
  expect(page.get('[role="status"]').text()).toBe(t("external.testPassed"));
  expect(saveLibrary).not.toHaveBeenCalled();
  await name.setValue("New name");
  await submit();
  expect(testConnection).toHaveBeenCalledOnce();
  expect(saveLibrary).toHaveBeenCalledOnce();
  expect(page.find("form").exists()).toBe(false);
});

it("discards stale success, prevents duplicate submits and stops before saving on failure", async () => {
  const { page, test, submit } = await editor();
  await test();
  await page.get("input[type=url]").setValue("https://example.test/dav/missing");
  expect(page.text()).not.toContain(t("external.testPassed"));
  let reject!: (e: Error) => void;
  vi.mocked(testConnection).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  await submit();
  await submit();
  expect(page.get("fieldset").attributes("disabled")).toBeDefined();
  expect(testConnection).toHaveBeenCalledTimes(2);
  reject(new StorageError("path", "PUT"));
  await flushPromises();
  const alert = page.get('[role="alert"]').text();
  expect(alert).toContain(t("external.storage.path"));
  expect(alert).not.toContain(t("external.conflict"));
  expect(saveLibrary).not.toHaveBeenCalled();
  expect(listLibraries).toHaveBeenCalledOnce();
  await submit();
  expect(testConnection).toHaveBeenCalledTimes(3);
  expect(saveLibrary).toHaveBeenCalledOnce();
});

it("preserves the read diagnosis and shows a residual object warning", async () => {
  const { page, test } = await editor();
  const e = new StorageError("redirect", "GET", "private server details");
  e.cleanupName = "dfx-test-" + "a".repeat(32);
  vi.mocked(testConnection).mockRejectedValueOnce(e);
  await test();
  const alert = page.get('[role="alert"]').text();
  expect(alert).toContain(t("external.storage.redirect"));
  expect(alert).toContain(e.cleanupName);
  expect(alert).not.toContain(e.message);
  expect(saveLibrary).not.toHaveBeenCalled();
});

it("does not test a rename and keeps a real catalog conflict distinct", async () => {
  const { page, name, submit } = await editor(true);
  await name.setValue("Changed name");
  vi.mocked(saveLibrary).mockRejectedValueOnce(new ApiError("Conflict", 409));
  await submit();
  expect(testConnection).not.toHaveBeenCalled();
  expect(page.get('[role="alert"]').text()).toBe(t("external.conflict"));
  expect(listLibraries).toHaveBeenCalledTimes(2);
});

it("retests credentials, transfer mode, carrier and density changes", async () => {
  const { page, test, submit } = await editor(true);
  await test();
  await page.get("input[autocomplete=off]").setValue("account");
  await page.get("input[type=password]").setValue("changed");
  await test();
  await page.get("select[name=mode]").setValue("relay");
  await test();
  await page.get('input[value="png"]').setValue(true);
  await test();
  await page.get("[name=dense]").setValue(true);
  expect(page.text()).toContain(t("decoration.upgrade"));
  expect(page.text()).not.toContain(t("external.testPassed"));
  await submit();
  expect(testConnection).toHaveBeenCalledTimes(5);
  expect(vi.mocked(testConnection).mock.calls.at(-1)![0]).toMatchObject({
    username: "account", password: "changed", mode: "relay", decoration: { carrier: "png", dense: true },
  });
  expect(vi.mocked(saveLibrary).mock.calls[0]![1].config.decoration?.dense).toBe(true);
});
