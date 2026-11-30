import { describe, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import FileList from "./FileList.vue";
import { keyOf } from "./fileMenu";
import { i18n } from "@/locales";
import type { FileMeta } from "@/api/types";
import type { Entry } from "./fileMenu";

vi.mock("@/workers/crypto", () => ({ cryptoApi: {}, ensureCryptoReady: vi.fn() }));

const global = { plugins: [i18n] } as const;

function makeFile(overrides: Partial<FileMeta> = {}): FileMeta {
  return {
    id: "f1",
    owner_id: "u1",
    status: "ready",
    total_size: 1024,
    chunk_count: 1,
    encrypted_manifest: "m",
    encrypted_manifest_nonce: "mn",
    encrypted_file_key: "k",
    encrypted_file_key_nonce: "kn",
    encrypted_parent_id: null,
    encrypted_parent_id_nonce: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}
const fileEntry = (f: FileMeta): Entry => ({ kind: "file", file: f });
const folderEntry = (id: string, name: string): Entry => ({ kind: "folder", folder: { id, name } });

describe("FileList", () => {
  it("renders grid cards (no list rows) when view='grid'", () => {
    const w = mount(FileList, {
      props: {
        entries: [fileEntry(makeFile({ id: "f1" }))],
        displayNames: {},
        view: "grid",
      },
      global,
    });
    expect(w.findAll("li").length).toBe(0);
    expect(w.text()).toMatch(/f1/);
  });

  it("keeps mixed entries actionable in photo tiles and opens the full image on click", async () => {
    const photo = makeFile({ id: "photo" });
    const w = mount(FileList, {
      props: {
        entries: [folderEntry("trips", "Trips"), fileEntry(photo), fileEntry(makeFile({ id: "doc" }))],
        displayNames: { photo: "sunrise.jpg", doc: "notes.txt" },
        view: "gallery",
      },
      global: { ...global, stubs: { FileThumbnail: true } },
    });
    expect(w.findAll("file-thumbnail-stub")).toHaveLength(2);
    await w.get('button[aria-label="sunrise.jpg"]').trigger("click");
    expect(w.emitted("openFile")?.[0]).toEqual([photo]);
    await w.get('button[aria-label="Trips"]').trigger("click");
    expect(w.emitted("openFolder")?.[0]).toEqual(["trips"]);
    await w.get('input[aria-label="Select notes.txt"]').trigger("click");
    expect(w.emitted("update:selection")?.[0]).toEqual([["filedoc"]]);
    await w.get('button[aria-label="Actions for sunrise.jpg"]').trigger("click");
    await flushPromises();
    await w.get('[role="menu"]').findAll("button").find(b => b.text() === "Download")!.trigger("click");
    expect(w.emitted("download")?.[0]).toEqual([photo]);
    await w.setProps({ entries: [fileEntry(photo)] });
    expect(w.findAll("file-thumbnail-stub")).toHaveLength(1);
  });

  it("renders list rows with the folder and file names", () => {
    const w = mount(FileList, {
      props: {
        entries: [folderEntry("d1", "Documents"), fileEntry(makeFile({ id: "f1" }))],
        displayNames: { f1: "report.pdf" },
        view: "list",
      },
      global,
    });
    const rows = w.findAll("li");
    expect(rows.length).toBe(2);
    expect(w.text()).toMatch(/Documents/);
    expect(w.text()).toMatch(/report\.pdf/);
  });

  it("clicking a folder row name emits openFolder; clicking a file name emits openFile", async () => {
    const w = mount(FileList, {
      props: {
        entries: [folderEntry("d1", "Docs"), fileEntry(makeFile({ id: "f1" }))],
        displayNames: {},
        view: "list",
      },
      global,
    });
    const nameButtons = w.findAll("button").filter((b) => b.classes().includes("truncate"));
    expect(nameButtons.length).toBe(2);
    await nameButtons[0].trigger("click");
    expect(w.emitted("openFolder")?.[0]).toEqual(["d1"]);
    await nameButtons[1].trigger("click");
    const ev = w.emitted("openFile");
    expect(ev).toBeTruthy();
    expect((ev![0][0] as FileMeta).id).toBe("f1");
  });

  it("⋯ menu delete item emits deleteFile for a ready file", async () => {
    const e = fileEntry(makeFile({ id: "f1" }));
    const w = mount(FileList, {
      props: { entries: [e], displayNames: {}, view: "list", selection: [] },
      global,
    });
    const trigger = w.findAll("button").find((b) => b.classes().includes("opacity-0"));
    expect(trigger).toBeTruthy();
    await trigger!.trigger("click");
    await flushPromises();
    const del = w.findAll("button").find((b) => b.text().trim() === "Delete");
    expect(del).toBeTruthy();
    await del!.trigger("click");
    await flushPromises();
    const ev = w.emitted("deleteFile");
    expect(ev).toBeTruthy();
    expect(ev![0][0]).toEqual(e.file);
  });

  it("⋯ menu rename item emits renameFile for a ready file", async () => {
    const e = fileEntry(makeFile({ id: "f1", status: "ready" }));
    const w = mount(FileList, {
      props: { entries: [e], displayNames: {}, view: "list", selection: [] },
      global,
    });
    const trigger = w.findAll("button").find((b) => b.classes().includes("opacity-0"));
    expect(trigger).toBeTruthy();
    await trigger!.trigger("click");
    await flushPromises();
    const rename = w.findAll("button").find((b) => b.text().trim() === "Rename");
    expect(rename).toBeTruthy();
    await rename!.trigger("click");
    await flushPromises();
    const ev = w.emitted("renameFile");
    expect(ev).toBeTruthy();
    expect(ev![0][0]).toEqual(e.file);
  });

  it("⋯ menu rename item is disabled for a non-ready file (no emit)", async () => {
    const e = fileEntry(makeFile({ id: "f1", status: "uploading" }));
    const w = mount(FileList, {
      props: { entries: [e], displayNames: {}, view: "list", selection: [] },
      global,
    });
    const trigger = w.findAll("button").find((b) => b.classes().includes("opacity-0"));
    expect(trigger).toBeTruthy();
    await trigger!.trigger("click");
    await flushPromises();
    const rename = w.findAll("button").find((b) => b.text().trim() === "Rename");
    expect(rename).toBeTruthy();
    // Headless UI marks a disabled MenuItem with aria-disabled + data-headlessui-state.
    expect(rename!.attributes("aria-disabled")).toBe("true");
    // Disabled MenuItems must not emit — the disable is the sole guard preventing
    // a rename on a file whose manifest unlockFile would reject.
    await rename!.trigger("click");
    await flushPromises();
    expect(w.emitted("renameFile")).toBeUndefined();
  });

  it("checkbox toggle emits update:selection with the entry key", async () => {
    const e = fileEntry(makeFile({ id: "f1" }));
    const w = mount(FileList, {
      props: {
        entries: [e],
        displayNames: {},
        view: "list",
        selection: [],
      },
      global,
    });
    await w.find('input[type="checkbox"]').trigger("click");
    const ev = w.emitted("update:selection");
    expect(ev).toBeTruthy();
    expect(ev![0][0]).toEqual([keyOf(e)]);
  });

  it("shift-clicking a second checkbox selects the range between", async () => {
    const a = fileEntry(makeFile({ id: "a" }));
    const b = fileEntry(makeFile({ id: "b" }));
    const c = fileEntry(makeFile({ id: "c" }));
    const w = mount(FileList, {
      props: {
        entries: [a, b, c],
        displayNames: {},
        view: "list",
        selection: [],
      },
      global,
    });
    const boxes = w.findAll('input[type="checkbox"]');
    await boxes[0].trigger("click");
    await boxes[2].trigger("click", { shiftKey: true });
    const ev = w.emitted("update:selection");
    expect(ev).toBeTruthy();
    expect(ev![1][0]).toEqual([keyOf(a), keyOf(b), keyOf(c)]);
  });

  it("clicking the name column header emits update:sortKey", async () => {
    const w = mount(FileList, {
      props: {
        entries: [fileEntry(makeFile({ id: "f1" }))],
        displayNames: {},
        view: "list",
        sortKey: "size",
      },
      global,
    });
    const nameBtn = w.findAll("button").find((b) => b.text().trim() === "Name");
    expect(nameBtn).toBeTruthy();
    await nameBtn!.trigger("click");
    expect(w.emitted("update:sortKey")![0][0]).toBe("name");
  });

  it("shows the source creation date, size and status in separate columns", () => {
    const original = Date.parse("2013-03-11T12:00:00Z");
    const w = mount(FileList, {
      props: {
        entries: [fileEntry(makeFile({ id: "f1", total_size: 2048, status: "uploading" }))],
        displayCreatedAt: { f1: original },
        displayNames: {},
        view: "list",
      },
      global,
    });
    const li = w.find("li");
    const kids = li.element.children;
    expect(kids.length).toBe(6);
    const format = new Intl.DateTimeFormat(i18n.global.locale.value, { dateStyle: "short", timeStyle: "short" });
    expect(kids[2].textContent).toBe(format.format(original));
    expect(kids[3].textContent).toBe("2.0 KB");
    expect(kids[4].textContent).toContain("Uploading");
  });

  it("renders the DfEmpty title when entries is empty", () => {
    const w = mount(FileList, {
      props: { entries: [], displayNames: {}, view: "list" },
      global,
    });
    expect(w.text()).toMatch(/Nothing here yet/);
    expect(w.findAll("li").length).toBe(0);
  });
});
