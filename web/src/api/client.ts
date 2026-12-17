/**
 * HTTP client wrapper. Adds JSON headers, Bearer token, and unwraps the
 * server's `{ "error": "..." }` envelope into a thrown `ApiError`.
 */

import type { TokenPair } from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  /** Skip JSON encoding and send body as-is (raw bytes). */
  rawBody?: BodyInit;
  /** Stream a successful response. Errors may still carry JSON details. */
  rawResponse?: boolean;
  /** Override Authorization header. `null` to omit. */
  token?: string | null;
  /** Extra headers. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
}

const BASE = ""; // Same-origin in production; Vite proxy in development.

const REFRESH_KEY = "df_refresh_token";
const DEVICE_KEY = "df_session_device";
const DEADLINE_KEY = "df_session_deadline";
const ATTEMPT_KEY = "df_refresh_attempt";
let authToken: string | null = null;
let refreshToken: string | null = null;
let sessionDevice: string | null = null;
let sessionGeneration = 0;
let refreshAt = 0;
let sessionDeadline = Infinity;
let inflightRefresh: Promise<boolean> | null = null;
let localSessionLock = Promise.resolve();

type SessionLostCallback = () => void | Promise<void>;
let sessionLostCallback: SessionLostCallback | null = null;

export function onSessionLost(cb: SessionLostCallback | null): void {
  sessionLostCallback = cb;
}

function accessClaims(token: string | null): { sub: string; dev: string; exp: number } | null {
  try {
    const payload = token!.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload));
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null, expiresIn = 0, sessionExpiresAt?: number): void {
  authToken = token;
  const now = Date.now();
  const expiry = sessionExpiresAt === undefined ? undefined : accessClaims(token)?.exp;
  const accessEndsAt = now + expiresIn * 1000;
  // Both absolute timestamps come from the server. Their difference also works
  // on clients whose clocks are several hours ahead or behind.
  sessionDeadline = sessionExpiresAt !== undefined && typeof expiry === "number"
    ? accessEndsAt + (sessionExpiresAt - expiry) * 1000
    : Infinity;
  if (Number.isFinite(sessionDeadline)) localStorage.setItem(DEADLINE_KEY, String(sessionDeadline));
  else localStorage.removeItem(DEADLINE_KEY);
  const finalAccess = expiry !== undefined && expiry === sessionExpiresAt;
  const lead = finalAccess ? 0 : Math.min(60, expiresIn / 5) * 1000;
  refreshAt = Math.min(accessEndsAt - lead, sessionDeadline);
}

export function nextRenewalDelay(): number | null {
  if (!refreshToken || document.visibilityState === "hidden") return null;
  const remaining = refreshAt - Date.now();
  // Bound the timer for long custom lifetimes and back off after a network error.
  if (remaining > 0) return Math.min(remaining, 2_147_483_647);
  const untilDeadline = sessionDeadline - Date.now();
  return untilDeadline > 0 ? Math.min(60_000, untilDeadline) : 60_000;
}

export function getAuthToken(): string | null {
  return authToken;
}

function saveRefreshToken(token: string): void {
  localStorage.setItem(REFRESH_KEY, token);
  refreshToken = token;
}

/** Persist the id before sending so a reload after a lost response can retry the exchange. */
function rotationIdFor(token: string): string {
  const saved = localStorage.getItem(ATTEMPT_KEY);
  if (saved) {
    try {
      const attempt = JSON.parse(saved) as { token: string; id: string };
      if (attempt.token === token && /^[0-9a-f]{32}$/.test(attempt.id)) return attempt.id;
    } catch { /* An incomplete record can be replaced. */ }
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(ATTEMPT_KEY, JSON.stringify({ token, id }));
  return id;
}

export function setRefreshToken(token: string | null, device: string | null = null): void {
  sessionGeneration++;
  inflightRefresh = null;
  sessionDevice = device;
  sessionDeadline = Infinity;
  localStorage.removeItem(DEADLINE_KEY);
  localStorage.removeItem(ATTEMPT_KEY);
  if (device) localStorage.setItem(DEVICE_KEY, device);
  else localStorage.removeItem(DEVICE_KEY);
  if (token) saveRefreshToken(token);
  else {
    localStorage.removeItem(REFRESH_KEY);
    refreshToken = null;
  }
}

export function getRefreshToken(): string | null {
  return refreshToken;
}

export function clearRefreshToken(): void {
  setRefreshToken(null);
}

/** Older installations have a persisted token without a device marker. */
export function loadStoredRefreshToken(): string | null {
  sessionGeneration++;
  inflightRefresh = null;
  sessionDevice = localStorage.getItem(DEVICE_KEY);
  const deadline = Number(localStorage.getItem(DEADLINE_KEY));
  sessionDeadline = deadline > 0 ? deadline : Infinity;
  refreshToken = localStorage.getItem(REFRESH_KEY);
  return refreshToken;
}

function isCurrentSession(generation: number): boolean {
  return generation === sessionGeneration && sessionDevice === localStorage.getItem(DEVICE_KEY);
}

/** Guard asynchronous work against logout or sign-in as another account. */
export function trackSession(): () => boolean {
  const generation = sessionGeneration;
  return () => isCurrentSession(generation);
}

/** Bind the local vault to the identity in the access JWT just returned by the server. */
export function matchesStoredIdentity(userId: string | null, device: string | null): boolean {
  if (sessionDevice && (!userId || sessionDevice !== device)) return false;
  if (!userId) return true; // Legacy sessions may have no saved vault.
  const claims = accessClaims(authToken);
  return claims?.sub === userId && (!device || claims.dev === device);
}

export function withSessionLock<T>(action: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request("dragonfox-session", action);
  const pending = localSessionLock.then(action);
  localSessionLock = pending.then(() => {}, () => {});
  return pending;
}

/** An explicit sign-in or sign-out in another tab also changes the local vault identity. */
export function didStoredSessionChange(event: StorageEvent): boolean {
  if (event.key !== DEVICE_KEY && event.key !== REFRESH_KEY && event.key !== null) return false;
  return sessionDevice !== localStorage.getItem(DEVICE_KEY)
    || Boolean(refreshToken) !== Boolean(localStorage.getItem(REFRESH_KEY));
}

export async function refreshAuthToken(): Promise<boolean> {
  if (!refreshToken) return false;
  if (inflightRefresh) return inflightRefresh;
  const generation = sessionGeneration;
  const exchange = async (): Promise<boolean> => {
    // A different tab may have rotated the refresh token while we waited.
    if (!isCurrentSession(generation)) return false;
    const current = localStorage.getItem(REFRESH_KEY);
    if (!current) return false;
    refreshToken = current;
    const res = !navigator.onLine && Date.now() >= sessionDeadline
      ? null
      : await fetch(`${BASE}/api/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: current, rotation_id: rotationIdFor(current) }),
          signal: AbortSignal.timeout?.(30_000),
        }).catch(() => null);
    const pair = res?.ok ? await res.json().catch(() => null) as TokenPair | null : null;
    if (!isCurrentSession(generation) || localStorage.getItem(REFRESH_KEY) !== current) return false;
    if (!pair?.access_token || !pair.refresh_token) {
      if (res?.status === 401 || Date.now() >= sessionDeadline) {
        clearRefreshToken();
        setAuthToken(null);
        await sessionLostCallback?.();
      }
      return false;
    }
    saveRefreshToken(pair.refresh_token);
    localStorage.removeItem(ATTEMPT_KEY);
    setAuthToken(pair.access_token, pair.expires_in, pair.session_expires_at);
    return true;
  };
  // Serialize rotations between tabs as well as concurrent requests in this tab.
  const pending = withSessionLock(exchange).catch(() => false);
  inflightRefresh = pending;
  try {
    return await pending;
  } finally {
    if (inflightRefresh === pending) inflightRefresh = null;
  }
}

export async function renewSessionIfDue(): Promise<void> {
  if (document.visibilityState !== "hidden" && refreshToken && Date.now() >= refreshAt) {
    await refreshAuthToken();
  }
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const {
    method = "GET",
    body,
    rawBody,
    rawResponse,
    token, // undefined => use current authToken (re-read on replay)
    headers = {},
    signal,
  } = opts;

  const buildInit = (): RequestInit => {
    const effectiveToken = token !== undefined ? token : authToken;
    const finalHeaders: Record<string, string> = { ...headers };
    if (effectiveToken) finalHeaders.Authorization = `Bearer ${effectiveToken}`;
    if (body !== undefined && !rawBody) finalHeaders["Content-Type"] = "application/json";
    const init: RequestInit = { method, headers: finalHeaders, signal };
    if (opts.redirect) init.redirect = opts.redirect;
    if (rawBody !== undefined) init.body = rawBody;
    else if (body !== undefined) init.body = JSON.stringify(body);
    return init;
  };

  const generation = sessionGeneration;
  const sentToken = authToken;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, buildInit());
  } catch (e) {
    throw new ApiError(`Network error: ${(e as Error).message}`, 0);
  }

  // Auto-refresh once on 401 (never on the refresh endpoint itself), then
  // replay the original request so the caller sees a success or a real error.
  if (
    res.status === 401 &&
    !path.startsWith("/api/auth/refresh") &&
    token === undefined &&
    getRefreshToken() &&
    isCurrentSession(generation)
  ) {
    const ok = (authToken && authToken !== sentToken) || await refreshAuthToken();
    if (ok && isCurrentSession(generation)) {
      try {
        res = await fetch(`${BASE}${path}`, buildInit());
      } catch (e) {
        throw new ApiError(`Network error: ${(e as Error).message}`, 0);
      }
    }
  }

  if (res.status === 204) return undefined as T;

  // Keep successful downloads streaming. JSON errors can carry a typed storage
  // failure even when the requested response was binary.
  if (rawResponse) {
    if (res.ok) return res as unknown as T;
    if (!res.headers.get("content-type")?.includes("application/json") ||
        Number(res.headers.get("content-length")) > 4096) {
      void res.body?.cancel().catch(() => {});
      throw new ApiError(res.statusText, res.status);
    }
  }

  const text = await res.text();
  let parsed: unknown = null;
  try {
    if (text) parsed = JSON.parse(text);
  } catch (error) {
    // Axum can reject an invalid request before the handler runs and send
    // plain text. Preserve its HTTP status for the caller's recovery path.
    if (res.ok) throw error;
  }

  if (!res.ok) {
    const message =
      (parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : res.statusText) || `HTTP ${res.status}`;
    throw new ApiError(message, res.status, parsed);
  }

  return parsed as T;
}

export const http = {
  get: <T>(path: string, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: "GET" }),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: "POST", body }),
  put: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: "PUT", body }),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: "PATCH", body }),
  delete: <T>(path: string, opts?: RequestOptions) =>
    request<T>(path, { ...opts, method: "DELETE" }),
};
