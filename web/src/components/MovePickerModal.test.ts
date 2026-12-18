import { describe, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { i18n } from "@/locales";

vi.mock("@/workers/crypto", () => ({ cryptoApi: {}, ensureCryptoReady: vi.fn() }));
vi.mock("@/api/files", () => ({ filesApi: {} }));
vi.mock("@/api/folders", () => ({ foldersApi: {} }));

import MovePickerModal from "./MovePickerModal.vue";
import { useFoldersStore } from "@/stores/folders";
import { useAuthStore } from "@/stores/auth";

// DfModal wraps Headless UI Dialog, which teleports its panel to document.body.
// Text/button assertions must therefore target document.body, not wrapper.text().
// All lookups go through data-testid or i18n.global.t so the test follows the
// active locale rather than locking to a translated literal.
const global = { plugins: [i18n] } as const;

describe("MovePickerModal", () => {
  it("lists root folders + a root button, emits pick(null) for root", async () => {
    setActivePinia(createPinia());
    const auth = useAuthStore();
    auth.masterKey = new Uint8Array(32) as any;
    const folders = useFoldersStore();
    folders.folders = [
      { id: "a", parentId: null, folderKey: new Uint8Array(32), name: "Alpha", createdAt: "" },
      { id: "b", parentId: "a", folderKey: new Uint8Array(32), name: "Beta", createdAt: "" },
    ] as any;

    const w = mount(MovePickerModal, { props: { open: true, excludeIds: ["a"] }, attachTo: document.body, global });
    await flushPromises();
    // "Alpha" is excluded (it's the moved folder itself); "Beta" is its
    // descendant and must also be excluded to prevent cycles.
    expect(document.body.textContent).not.toMatch(/Alpha/);
    expect(document.body.textContent).not.toMatch(/Beta/);
    expect(document.body.textContent).toContain(i18n.global.t("drive.root"));

    const rootBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="move-root-btn"]')!;
    rootBtn.click();
    await flushPromises();
    expect(w.emitted("pick")?.[0]).toEqual([null]);
    w.unmount();
  });

  it("offers the local root and other libraries from a mount, but only local parents for mounts", async () => {
    setActivePinia(createPinia());
    const folders = useFoldersStore();
    folders.currentFolderId = "mount:one";
    vi.spyOn(folders, "navigation", "get").mockReturnValue(new Map([
      ["local", { id: "local", name: "Work", parentId: null }],
      ["mount:one", { id: "mount:one", name: "Archive", parentId: "local", provider: "WebDAV" }],
      ["mount:two", { id: "mount:two", name: "Photos", parentId: null, provider: "S3" }],
      ["mount:two:child", { id: "mount:two:child", name: "Camera", parentId: "mount:two" }],
    ]));
    const w = mount(MovePickerModal, { props: { open: true }, attachTo: document.body, global });
    await flushPromises();
    const button = [...document.body.querySelectorAll("button")].find(el => el.textContent?.includes("Camera"));
    button!.click();
    expect(w.emitted("pick")?.[0]).toEqual(["mount:two:child"]);
    document.body.querySelector<HTMLButtonElement>('[data-testid="move-root-btn"]')!.click();
    expect(w.emitted("pick")?.[1]).toEqual([null]);
    await w.setProps({ localOnly: true });
    expect(document.body.textContent).toContain("Work");
    expect(document.body.textContent).not.toMatch(/Archive|Camera|Photos/);
    w.unmount();
  });

  it("renders nothing when open is false", () => {
    setActivePinia(createPinia());
    const w = mount(MovePickerModal, { props: { open: false }, attachTo: document.body, global });
    expect(document.body.textContent).not.toContain(i18n.global.t("drive.moveTo"));
    w.unmount();
  });
});
