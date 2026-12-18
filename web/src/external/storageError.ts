export type StorageMethod = "GET" | "PUT" | "DELETE" | "MKCOL";

const relayCodes = [
  "relay", "library_missing", "auth", "forbidden", "path", "missing", "redirect", "timeout", "network", "too_large",
  "quota", "rate_limited", "unsupported", "locked", "provider", "target", "invalid_data",
] as const;
export type StorageErrorCode = typeof relayCodes[number] | "cors_network";

/** Untrusted provider failures must never be handled as account or catalog errors. */
export class StorageError extends Error {
  cleanupName?: string;

  constructor(readonly code: StorageErrorCode, readonly method: StorageMethod, message: string = code) {
    super(message);
    this.name = "StorageError";
  }
}

export function relayCode(body: unknown): StorageErrorCode | undefined {
  if (body && typeof body === "object" && "storage_error" in body) {
    return relayCodes.find(code => code === body.storage_error);
  }
}

export function providerCode(status: number, method: StorageMethod): StorageErrorCode {
  if (status >= 300 && status < 400) return "redirect";
  switch (status) {
    case 401: return "auth";
    case 403: return "forbidden";
    case 404: return method === "PUT" || method === "MKCOL" ? "path" : "missing";
    case 409: return "path";
    case 405: case 501: return "unsupported";
    case 408: case 504: return "timeout";
    case 413: return "too_large";
    case 423: return "locked";
    case 429: return "rate_limited";
    case 507: return "quota";
    default: return "provider";
  }
}
