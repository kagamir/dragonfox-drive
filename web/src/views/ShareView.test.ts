import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import FilePreviewModal from "@/components/FilePreviewModal.vue";
import { i18n } from "@/locales";
import ShareView from "./ShareView.vue";

const { chunk, decryptChunk } = vi.hoisted(() => ({ chunk: vi.fn(), decryptChunk: vi.fn() }));
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { shareId: "photo" } }) }));
vi.mock("@/api/shares", () => ({
  sharesApi: {
    get: async () => ({ encrypted_file_key: "YQ==", encrypted_file_key_nonce: "YQ==", share_salt: "YQ==" }),
    getChunk: chunk,
  },
}));
vi.mock("@/workers/crypto", () => ({
  ensureCryptoReady: async () => {},
  cryptoApi: {
    deriveShareKey: async () => new Uint8Array(32),
    unwrapFileKeyForShare: async () => new Uint8Array(32),
    decryptManifestWithKey: async () => ({ name: "Trip.jpg", mime: "image/jpeg", size: 7, iv_base: "YQ==", content_id: "photo" }),
    decryptChunk,
  },
}));

function mountShare() {
  return mount(ShareView, { global: { plugins: [i18n], stubs: { FilePreviewModal: true } } });
}

describe("shared image preview", () => {
  beforeEach(() => {
    chunk.mockReset();
    decryptChunk.mockReset();
    window.location.hash = "#/s/photo?k=YQ%3D%3D";
  });

  it("opens before fetching the photo and discards a response arriving after close", async () => {
    let finish!: (response: Response) => void;
    chunk.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const view = mountShare();
    await flushPromises();
    await view.get("#share-preview").trigger("click");
    const modal = view.getComponent(FilePreviewModal);
    expect(modal.props()).toMatchObject({ kind: "image", name: "Trip.jpg", url: "", navigating: true });
    const signal = chunk.mock.calls[0]![2] as AbortSignal;
    modal.vm.$emit("close");
    await flushPromises();
    expect(signal.aborted).toBe(true);
    finish(new Response(new Uint8Array(7)));
    await flushPromises();
    expect(decryptChunk).not.toHaveBeenCalled();
    expect(view.findComponent(FilePreviewModal).exists()).toBe(false);
    view.unmount();
  });

  it("ends the spinner and shows a recoverable error inside the viewer", async () => {
    chunk.mockRejectedValueOnce(new Error("offline"));
    const view = mountShare();
    await flushPromises();
    await view.get("#share-preview").trigger("click");
    await flushPromises();
    const modal = view.getComponent(FilePreviewModal);
    expect(modal.props()).toMatchObject({ navigating: false, navigationError: i18n.global.t("share.previewFailed") });
    modal.vm.$emit("close");
    await flushPromises();
    expect(view.get("#share-preview").exists()).toBe(true);
    view.unmount();
  });
});
