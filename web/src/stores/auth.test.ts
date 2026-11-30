import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the crypto + worker deps so the test exercises store orchestration
// (prelogin → derive → login → unwrap → persist → setSession), not real Argon2.
vi.mock("@/crypto/kdf", () => ({
  normaliseUsername: (s: string) => s.trim().toLowerCase(),
  derivePasswordKey: vi.fn(async () => new Uint8Array(32)),
  deriveAuthVerifier: vi.fn(() => new Uint8Array(32)),
  KDF_SALT_BYTES: 16,
  randomBytes: vi.fn(() => new Uint8Array(16)),
}));
vi.mock("@/crypto/keys", () => ({
  generateMasterKey: () => new Uint8Array(32),
  wrapMasterKey: vi.fn(async () => ({
    ciphertext: new Uint8Array(8),
    iv: new Uint8Array(12),
  })),
  unwrapMasterKey: vi.fn(async () => new Uint8Array(32)),
  getOrCreateDeviceKey: vi.fn(async () => new Uint8Array(32)),
  persistDeviceWrap: vi.fn(async () => {}),
  persistDeviceId: vi.fn(async () => {}),
  loadDeviceWrap: vi.fn(async () => null),
  loadDeviceId: vi.fn(async () => null),
  clearDeviceWrap: vi.fn(async () => {}),
  clearDeviceId: vi.fn(async () => {}),
}));
vi.mock("@/workers/crypto", () => ({ ensureCryptoReady: vi.fn(async () => {}) }));

import { setActivePinia, createPinia } from "pinia";
import { useAuthStore } from "./auth";
import { setAuthToken, getAuthToken, getRefreshToken, nextRenewalDelay } from "@/api/client";
import { clearDeviceWrap, loadDeviceId, loadDeviceWrap, unwrapMasterKey } from "@/crypto/keys";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  setAuthToken(null);
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("login", () => {
  it("calls prelogin then login and sets the session", async () => {
    const calls: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      calls.push(url);
      if (url.endsWith("/api/auth/prelogin")) {
        return new Response(JSON.stringify({ kdf_salt: "ab", server_salt: "cd" }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/auth/login")) {
        return new Response(
          JSON.stringify({
            user_id: "u1",
            username: "alice",
            device_id: "dev-1",
            encrypted_master_key: "eA==",
            encrypted_master_key_nonce: "bm9uY2U=",
            kdf_salt: "ab",
            tokens: {
              access_token: "AT",
              refresh_token: "RT",
              expires_in: 900,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const auth = useAuthStore();
    await auth.login({ username: "Alice", password: "pw" });

    expect(auth.isAuthenticated).toBe(true);
    expect(auth.username).toBe("alice");
    expect(getRefreshToken()).toBe("RT");
    expect(calls.some((u) => u.endsWith("/api/auth/prelogin"))).toBe(true);
    expect(calls.some((u) => u.endsWith("/api/auth/login"))).toBe(true);
  });

  it("leaves the session unset when login fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/prelogin")) {
        return new Response(JSON.stringify({ kdf_salt: "ab", server_salt: "cd" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: "bad credentials" }), { status: 401 });
    });
    const auth = useAuthStore();
    await expect(auth.login({ username: "alice", password: "bad" })).rejects.toThrow();
    expect(auth.isAuthenticated).toBe(false);
  });
});

describe("ensureSessionRestored (refresh-page race fix)", () => {
  function mockRefreshSuccess(accessToken = "AT2") {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        return new Response(
          JSON.stringify({ access_token: accessToken, refresh_token: "RT2", expires_in: 900 }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    });
  }

  function mockRefreshFailure() {
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ error: "token expired" }), { status: 401 }),
    );
  }

  it("triggers the refresh-token exchange only once across concurrent callers", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    mockRefreshSuccess();
    const auth = useAuthStore();
    // The router guard and main.ts both call this on first paint; Pinia
    // wraps action return values so identity comparison is unreliable, but
    // the underlying restore must run exactly once (single /refresh call).
    await Promise.all([auth.ensureSessionRestored(), auth.ensureSessionRestored()]);
    const refreshCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).endsWith("/api/auth/refresh"),
    );
    expect(refreshCalls).toHaveLength(1);
    expect(auth.isAuthenticated).toBe(true);
  });

  it("marks the session authenticated when the refresh token is still valid", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    mockRefreshSuccess();
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(true);
    expect(getRefreshToken()).toBe("RT2");
  });

  it("leaves the session unauthenticated when the refresh token is expired/revoked", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    mockRefreshFailure();
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(false);
    expect(getRefreshToken()).toBeNull();
    expect(clearDeviceWrap).toHaveBeenCalledTimes(1);
  });

  it("keeps isRestoring true until the restore promise settles", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    let resolveRefresh!: (r: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const auth = useAuthStore();
    const p = auth.ensureSessionRestored();
    // Let the restore coroutine advance until it hits the pending fetch.
    await vi.waitFor(() => expect(resolveRefresh).toBeDefined());
    expect(auth.isRestoring).toBe(true);
    resolveRefresh(
      new Response(
        JSON.stringify({ access_token: "AT2", refresh_token: "RT2", expires_in: 900 }),
        { status: 200 },
      ),
    );
    await p;
    expect(auth.isRestoring).toBe(false);
    expect(auth.isAuthenticated).toBe(true);
  });

  it("treats an absent refresh token as 'nothing to restore' (no logout storm)", async () => {
    // No df_refresh_token in localStorage.
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.isRestoring).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["network", "503"])("preserves the vault after a %s error and restores on reconnect", async (failure) => {
    localStorage.setItem("df_refresh_token", "RT");
    if (failure === "network") fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    else fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(false);
    expect(getRefreshToken()).toBe("RT");
    expect(localStorage.getItem("df_refresh_token")).toBe("RT");
    expect(clearDeviceWrap).not.toHaveBeenCalled();
    mockRefreshSuccess();
    await auth.renewWhileVisible();
    expect(auth.isAuthenticated).toBe(true);
    expect(localStorage.getItem("df_refresh_token")).toBe("RT2");
  });

  it.each(["401", "offline"])("expires an active 30-day session at its fixed deadline (%s)", async (result) => {
    const day = 86_400;
    const serverStart = 1_700_000_000;
    const deadline = serverStart + 30 * day;
    const localStart = 1_900_000_000_000; // A different local clock must not change the session age.
    let now = localStart;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      localStorage.setItem("df_refresh_token", "RT");
      fetchMock.mockImplementation(async () => {
        const elapsed = (now - localStart) / 1000;
        const ttl = Math.min(8 * 3600, 30 * day - elapsed);
        if (ttl <= 0) {
          if (result === "offline") throw new TypeError("connection lost");
          return new Response("{}", { status: 401 });
        }
        const exp = serverStart + elapsed + ttl;
        const claims = btoa(JSON.stringify({ sub: "alice", dev: "phone", exp }));
        return Response.json({
          access_token: `header.${claims}.sig`, refresh_token: `r-${elapsed}`,
          expires_in: ttl, session_expires_at: deadline,
        });
      });
      const auth = useAuthStore();
      await auth.ensureSessionRestored();
      expect(auth.isAuthenticated).toBe(true);
      expect(nextRenewalDelay()).toBe((8 * 3600 - 60) * 1000);
      for (let days = 1; days < 30; days++) {
        now = localStart + days * day * 1000;
        await auth.renewWhileVisible();
        expect(auth.isAuthenticated).toBe(true);
      }
      now = localStart + (30 * day - 90) * 1000;
      await auth.renewWhileVisible();
      expect(nextRenewalDelay()).toBe(90_000);
      const rotations = fetchMock.mock.calls.length;
      now += 89_999;
      await auth.renewWhileVisible();
      expect(fetchMock).toHaveBeenCalledTimes(rotations);
      expect(auth.isAuthenticated).toBe(true);
      now++;
      await auth.renewWhileVisible();
      expect(auth.isAuthenticated).toBe(false);
      expect(getAuthToken()).toBeNull();
      expect(getRefreshToken()).toBeNull();
      expect(localStorage.getItem("df_session_deadline")).toBeNull();
      expect(clearDeviceWrap).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("discards a saved vault belonging to another device", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    localStorage.setItem("df_session_device", "device-a");
    vi.mocked(loadDeviceId).mockResolvedValueOnce("device-b");
    mockRefreshSuccess();
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(false);
    expect(unwrapMasterKey).not.toHaveBeenCalled();
    expect(auth.masterKey).toBeNull();
    expect(localStorage.getItem("df_refresh_token")).toBeNull();
  });

  it("revokes the server device on explicit sign-out and clears local keys", async () => {
    localStorage.setItem("df_refresh_token", "RT");
    mockRefreshSuccess();
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    fetchMock.mockResolvedValueOnce(new Response("{}"));
    await auth.logout();
    expect(fetchMock.mock.lastCall?.[0]).toBe("/api/auth/logout");
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe("Bearer AT2");
    expect(auth.isAuthenticated).toBe(false);
    expect(localStorage.getItem("df_refresh_token")).toBeNull();
    expect(clearDeviceWrap).toHaveBeenCalledTimes(1);
  });

  it("cannot attach a legacy account's vault to a different signed-in account", async () => {
    localStorage.setItem("df_refresh_token", "old-format");
    vi.mocked(loadDeviceWrap).mockResolvedValueOnce({
      userId: "old-user", username: "alice",
      wrap: { ciphertext: new Uint8Array(8), iv: new Uint8Array(12) },
    });
    const claims = btoa(JSON.stringify({ sub: "other-user", dev: "other-device" }));
    mockRefreshSuccess(`header.${claims}.signature`);
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(false);
    expect(unwrapMasterKey).not.toHaveBeenCalled();
    expect(clearDeviceWrap).toHaveBeenCalledTimes(1);
  });

  it("restores the username from the persisted device wrap", async () => {
    // The /api/auth/refresh response only carries tokens, so the username
    // must come from the device-identity bundle in IndexedDB. Without this,
    // the Settings page's "Signed in as <name>" goes blank after refresh.
    localStorage.setItem("df_refresh_token", "RT");
    vi.mocked(loadDeviceWrap).mockResolvedValueOnce({
      userId: "u1",
      username: "alice",
      wrap: { ciphertext: new Uint8Array(8), iv: new Uint8Array(12) },
    });
    const claims = btoa(JSON.stringify({ sub: "u1", dev: "old-device" }));
    mockRefreshSuccess(`header.${claims}.signature`);
    const auth = useAuthStore();
    await auth.ensureSessionRestored();
    expect(auth.isAuthenticated).toBe(true);
    expect(auth.username).toBe("alice");
  });
});
