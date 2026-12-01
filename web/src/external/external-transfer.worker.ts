import { directObjectRequest } from "./directRequest";

self.onmessage = async ({ data }) => {
  try {
    const result = await directObjectRequest(data);
    self.postMessage(result, { transfer: result.body ? [result.body] : [] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Storage transfer failed" });
  }
};
