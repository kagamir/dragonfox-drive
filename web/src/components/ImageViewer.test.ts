import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, describe, it, expect, vi } from "vitest";
import { i18n } from "@/locales";
import ImageViewer from "./ImageViewer.vue";

class FakeWorker {
  static instances: FakeWorker[] = [];
  postMessage = vi.fn();
  terminate = vi.fn();
  onmessage?: (event: { data: Record<string, unknown> }) => void;
  onerror?: () => void;
  constructor() { FakeWorker.instances.push(this); }
}

const imageBlob = new Blob(["photo"], { type: "image/jpeg" });
function setup() {
  FakeWorker.instances = [];
  vi.stubGlobal("Worker", FakeWorker);
  return mount(ImageViewer, { attachTo: document.body, props: { canPrevious: true, canNext: true, url: "blob:one", blob: imageBlob, name: "One.jpg" }, global: { plugins: [i18n] } });
}
afterEach(() => vi.unstubAllGlobals());

describe("local photo preview", () => {
  it("keeps the spinner through retrieval and bitmap decoding, and releases it on failure", async () => {
    const wrapper = setup();
    const spinner = () => wrapper.find('[role="status"][aria-label="Loading…"]').exists();
    await wrapper.setProps({ url: "", navigating: true });
    expect(spinner()).toBe(true);
    expect(wrapper.find("img").exists()).toBe(false);
    expect(wrapper.get('[data-testid="photo-close"]').exists()).toBe(true);

    await wrapper.setProps({ url: "blob:downloaded", navigating: false });
    const img = wrapper.get("img");
    let finish!: () => void;
    Object.defineProperties(img.element, {
      naturalWidth: { value: 100 }, naturalHeight: { value: 75 },
      decode: { value: () => new Promise<void>(resolve => { finish = resolve; }) },
    });
    await img.trigger("load");
    expect(spinner()).toBe(true);
    expect(wrapper.find('[data-testid="photo-zoom"]').exists()).toBe(false);
    finish();
    await flushPromises();
    expect(spinner()).toBe(false);
    expect(wrapper.get('[data-testid="photo-zoom"]').exists()).toBe(true);

    await wrapper.setProps({ url: "blob:damaged" });
    const damaged = wrapper.get("img");
    Object.defineProperty(damaged.element, "decode", { value: () => Promise.reject(new Error("decode failed")) });
    await damaged.trigger("load");
    await flushPromises();
    expect(spinner()).toBe(false);
    expect(wrapper.text()).toContain(i18n.global.t("imageDetails.unsupported"));
    expect(wrapper.find('[data-testid="photo-next"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("ignores a bitmap decode that finishes after the photo changes", async () => {
    const wrapper = setup();
    const first = wrapper.get("img");
    let reject!: () => void;
    Object.defineProperty(first.element, "decode", {
      value: () => new Promise<void>((_, fail) => { reject = () => fail(new Error("stale decode")); }),
    });
    await first.trigger("load");
    await wrapper.setProps({ url: "blob:two", name: "Two.jpg" });
    reject();
    await flushPromises();
    expect(wrapper.find("img").attributes("src")).toBe("blob:two");
    expect(wrapper.text()).not.toContain(i18n.global.t("imageDetails.unsupported"));
    expect(wrapper.find(".photo-loading").exists()).toBe(true);
    wrapper.unmount();
  });

  it("loads details on demand and keeps the photo visible when metadata fails", async () => {
    const wrapper = setup();
    expect(FakeWorker.instances).toHaveLength(0);
    await wrapper.get("button[aria-expanded]").trigger("click");
    const worker = FakeWorker.instances[0]!;
    expect(worker.postMessage).toHaveBeenCalledWith(imageBlob);
    worker.onerror?.();
    await flushPromises();
    expect(wrapper.text()).toContain("could not be read");
    expect(wrapper.find("img").exists()).toBe(true);
    expect(worker.terminate).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps the drawer open across photos, then restores keyboard focus when Escape closes it", async () => {
    const wrapper = setup();
    const toggle = wrapper.get('[data-testid="photo-info-toggle"]');
    const panel = wrapper.get('[data-testid="photo-info-drawer"]');
    await toggle.trigger("click");
    await flushPromises();
    expect(panel.element.contains(document.activeElement)).toBe(true);
    await wrapper.setProps({ url: "blob:two", name: "Two.jpg", blob: new Blob(["two"]) });
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(panel.text()).toContain("Two.jpg");
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeWorker.instances[0]!.terminate).toHaveBeenCalledOnce();
    await panel.get("button").trigger("keydown", { key: "Escape" });
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle.element);
    expect(wrapper.emitted("close")).toBeUndefined();
    wrapper.unmount();
  });

  it.each([
    [1000, "21%", "7%"],
    [21000, "1%", "0.3%"],
  ] as const)("shows the fit and minimum percentages for a %d px image", async (width, fit, minimum) => {
    const wrapper = setup();
    const stage = wrapper.get('[data-testid="photo-stage"]');
    Object.defineProperties(stage.element, { clientWidth: { value: 210 }, clientHeight: { value: 210 } });
    const img = wrapper.get("img");
    Object.defineProperties(img.element, { naturalWidth: { value: width }, naturalHeight: { value: width } });
    await img.trigger("load");
    const percent = wrapper.get('[data-testid="photo-zoom"]');
    expect(percent.text()).toBe(fit);
    for (let i = 0; i < 4; i++) await stage.trigger("keydown", { key: "-" });
    expect(percent.text()).toBe(minimum);
    await stage.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("navigate")).toEqual([[-1]]);
    const reset = wrapper.get('[data-testid="photo-fit"]');
    expect(reset.attributes("disabled")).toBeUndefined();
    await reset.trigger("click");
    expect(percent.text()).toBe(fit);
    wrapper.unmount();
  });

  it("checks the actual scale even when wheel zoom still displays the fit percentage", async () => {
    const wrapper = setup();
    const stage = wrapper.get('[data-testid="photo-stage"]');
    Object.defineProperties(stage.element, { clientWidth: { value: 500 }, clientHeight: { value: 500 } });
    const img = wrapper.get("img");
    Object.defineProperties(img.element, { naturalWidth: { value: 1000 }, naturalHeight: { value: 1000 } });
    await img.trigger("load");
    const wheel = async (deltaY: number) => {
      const event = Object.assign(new WheelEvent("wheel", { deltaY, cancelable: true }), { clientX: 250, clientY: 250 });
      stage.element.dispatchEvent(event);
      await wrapper.vm.$nextTick();
    };
    // These small deltas cross fit without changing the displayed whole percent.
    await wheel(-1);
    expect(wrapper.get('[data-testid="photo-zoom"]').text()).toBe("50%");
    expect(wrapper.find('[data-testid="photo-next"]').exists()).toBe(false);
    await stage.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("navigate")).toBeUndefined();
    await wheel(2);
    expect(wrapper.get('[data-testid="photo-zoom"]').text()).toBe("50%");
    await wrapper.get('[data-testid="photo-next"]').trigger("click");
    expect(wrapper.emitted("navigate")).toEqual([[1]]);
    wrapper.unmount();
  });

  it("allows keyboard navigation at fit, locks it above fit or while loading, and restores it with 0", async () => {
    const wrapper = setup();
    const stage = wrapper.get('[data-testid="photo-stage"]');
    Object.defineProperties(stage.element, { clientWidth: { value: 500 }, clientHeight: { value: 400 } });
    const img = wrapper.get("img");
    Object.defineProperties(img.element, { naturalWidth: { value: 1000 }, naturalHeight: { value: 600 } });
    await img.trigger("load");
    const keyboard = (key: string) => stage.trigger("keydown", { key });
    const percent = wrapper.get('[data-testid="photo-zoom"]');
    expect(percent.text()).toBe("50%");
    await keyboard("ArrowRight");
    expect(wrapper.emitted("navigate")).toEqual([[1]]);
    await keyboard("+");
    expect(percent.text()).toBe("75%");
    await keyboard("ArrowLeft");
    expect(wrapper.emitted("navigate")).toHaveLength(1);
    await keyboard("0");
    expect(percent.text()).toBe("50%");
    await wrapper.setProps({ navigating: true });
    await keyboard("ArrowLeft");
    expect(wrapper.emitted("navigate")).toHaveLength(1);
    await wrapper.setProps({ navigating: false });
    await keyboard("ArrowLeft");
    expect(wrapper.emitted("navigate")).toEqual([[1], [-1]]);
    wrapper.unmount();
  });
});
