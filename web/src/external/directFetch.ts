import { StorageError, type StorageErrorCode, type StorageMethod } from "./storageError";

// Run each provider request in a worker with its own connect-src policy. Its
// lifetime also bounds access to the provider authorization header.
type WorkerResult = { status: number; body?: ArrayBuffer } | { error: StorageErrorCode };

export async function directFetch(url: string, init: RequestInit & { method: StorageMethod }): Promise<Response> {
  const signal = init.signal;
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./external-transfer.worker.ts", import.meta.url), { type: "module" });
  let onAbort: (() => void) | undefined;
  try {
    const result = await new Promise<WorkerResult>((resolve, reject) => {
      onAbort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.onmessage = (event: MessageEvent<WorkerResult>) => resolve(event.data);
      worker.onerror = () => reject(new Error("Storage transfer worker failed"));
      worker.onmessageerror = () => reject(new Error("Unreadable storage transfer response"));
      worker.postMessage({
        url, method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
        body: init.body,
      });
    });
    if ("error" in result) throw new StorageError(result.error, init.method);
    return new Response(result.body ?? null, { status: result.status });
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    worker.terminate();
  }
}
