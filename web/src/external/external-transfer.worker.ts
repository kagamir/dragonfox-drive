import { directObjectRequest } from "./directRequest";
import { StorageError } from "./storageError";

self.onmessage = async ({ data }) => {
  const timeout = AbortSignal.timeout(120_000);
  try {
    const result = await directObjectRequest(data, timeout);
    self.postMessage(result, { transfer: result.body ? [result.body] : [] });
  } catch (error) {
    // Never forward browser error messages containing provider URLs or credentials.
    // A timeout during a streaming read may surface as a generic AbortError.
    const timedOut = timeout.aborted || (error instanceof DOMException && error.name === "TimeoutError");
    const code = error instanceof StorageError ? error.code : timedOut ? "timeout" : "cors_network";
    self.postMessage({ error: code });
  }
};
