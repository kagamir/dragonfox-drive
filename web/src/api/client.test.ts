import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import {
  request,
  setAuthToken,
  getAuthToken,
  setRefreshToken,
  getRefreshToken,
  clearRefreshToken,
  refreshAuthToken,
  renewSessionIfDue,
  nextRenewalDelay,
  loadStoredRefreshToken,
  ApiError,
  http as httpApi,
} from "./client";

// We stub `fetch` per-test rather than using msw: msw's Response body streams
// conflict with happy-dom's FetchResponse.text() consumer ("ReadableStream
// is locked"). A fresh `new Response(...)` returned from a vi.fn avoids that.
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  setAuthToken(null);
  clearRefreshToken();
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth token accessors", () => {
  it("round-trips a token", () => {
    setAuthToken("abc");
    expect(getAuthToken()).toBe("abc");
  });

  it("clears with null", () => {
    setAuthToken("xyz");
    setAuthToken(null);
    expect(getAuthToken()).toBeNull();
  });
});

describe("request", () => {
  it("preserves HTTP status for a rejected storage policy with a plain text response", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Failed to deserialize the JSON body", { status: 422 }));
    await expect(httpApi.put("/api/storage-decoration", { flat: false })).rejects.toMatchObject({ status: 422 });
  });

  it("parses a JSON success response", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, n: 42 }), { status: 200 }),
    );
    const res = await request<{ ok: boolean; n: number }>("/api/x");
    expect(res).toEqual({ ok: true, n: 42 });
  });

  it("sends JSON Content-Type and stringifies a body", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await request("/api/x", { method: "POST", body: { a: 1 } });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
  });

  it("throws ApiError with status + body on an error envelope", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "bad input" }), { status: 400 }),
    );
    try {
      await request("/api/fail", { method: "POST", body: {} });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(400);
      expect((e as ApiError).message).toBe("bad input");
    }
  });

  it("falls back to statusText when the error body has no `error` field", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 500, statusText: "Internal" }));
    try {
      await request("/api/x");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(500);
    }
  });

  it("returns undefined for HTTP 204", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await request("/api/n", { method: "DELETE" })).toBeUndefined();
  });

  it("throws ApiError with status 0 when fetch rejects", async () => {
    fetchMock.mockRejectedValue(new TypeError("network down"));
    const err = (await request("/api/net").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
  });

  it("returns the raw Response when rawResponse is set", async () => {
    fetchMock.mockResolvedValueOnce(new Response("rawbody", { status: 200 }));
    const res = await request<Response>("/api/blob", { rawResponse: true });
    expect(res).toBeInstanceOf(Response);
    expect(await res.text()).toBe("rawbody");
  });

  it("passes rawBody through untouched", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await request("/api/raw", { method: "PUT", rawBody: "literal-body" });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe("literal-body");
    // rawBody must NOT trigger the JSON Content-Type header.
    expect(init.headers["Content-Type"]).toBeUndefined();
  });

  it("injects Authorization header when token is set", async () => {
    setAuthToken("TKN");
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({}), { status: 200 }),
    );
    await request("/api/authed");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe("Bearer TKN");
  });

  it("omits Authorization header when token is null", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({}), { status: 200 }),
    );
    await request("/api/noauth");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBeUndefined();
  });

  it("forwards the AbortSignal to fetch", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({}), { status: 200 }),
    );
    const ctrl = new AbortController();
    await request("/api/x", { signal: ctrl.signal });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.signal).toBe(ctrl.signal);
  });
});

describe("http method helpers", () => {
  it("maps get/post/put/delete to the right methods", async () => {
    // mockImplementation creates a fresh Response per call — a Response body
    // can only be consumed once, so a shared mockResolvedValue would throw
    // "Body has already been used" on the second call.
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({}), { status: 200 }),
    );
    await httpApi.get("/api/m");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
    await httpApi.post("/api/m", {});
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
    await httpApi.put("/api/m", {});
    expect(fetchMock.mock.calls[2][1].method).toBe("PUT");
    await httpApi.delete("/api/m");
    expect(fetchMock.mock.calls[3][1].method).toBe("DELETE");
  });
});

describe("refresh-token storage", () => {
  it("persists to localStorage and reads back", () => {
    setRefreshToken("rt-1");
    expect(getRefreshToken()).toBe("rt-1");
    expect(localStorage.getItem("df_refresh_token")).toBe("rt-1");
  });
  it("clears from both memory and localStorage", () => {
    setRefreshToken("rt-1");
    clearRefreshToken();
    expect(getRefreshToken()).toBeNull();
    expect(localStorage.getItem("df_refresh_token")).toBeNull();
  });
});

describe("401 auto-refresh", () => {
  it("refreshes once and replays the request on 401", async () => {
    setRefreshToken("old-refresh");
    setAuthToken("old-access");
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        return new Response(
          JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh" }),
          { status: 200 },
        );
      }
      // guarded endpoint: first call 401, replay 200
      const guardedCalls = fetchMock.mock.calls.filter(
        (c) => !(c[0] as string).endsWith("/api/auth/refresh"),
      ).length;
      if (guardedCalls === 1) {
        return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const res = await request<{ ok: boolean }>("/api/files");
    expect(res).toEqual({ ok: true });
    expect(getAuthToken()).toBe("new-access");
    expect(getRefreshToken()).toBe("new-refresh");
  });

  it("clears the refresh token when refresh itself fails", async () => {
    setRefreshToken("bad");
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
    });
    await expect(request("/api/x")).rejects.toThrow();
    expect(getRefreshToken()).toBeNull();
  });

  it("deduplicates concurrent 401s to a single refresh", async () => {
    setRefreshToken("r");
    let refreshCalls = 0;
    const hits = new Map<string, number>();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        refreshCalls++;
        return new Response(
          JSON.stringify({ access_token: "a", refresh_token: "r2" }),
          { status: 200 },
        );
      }
      const n = (hits.get(url) ?? 0) + 1;
      hits.set(url, n);
      if (n === 1) return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await Promise.all([request("/api/x"), request("/api/y")]);
    expect(refreshCalls).toBe(1);
  });
});


describe("session renewal", () => {
  const tokenResponse = () => new Response(JSON.stringify({
    access_token: "next-access", refresh_token: "next-refresh", expires_in: 900,
  }));

  it("renews before access expiry and uses the replacement already saved by another tab", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      setRefreshToken("previous", "device-1");
      setAuthToken("access", 8 * 3600);
      localStorage.setItem("df_refresh_token", "other-tab-replacement");
      fetchMock.mockResolvedValueOnce(tokenResponse());
      await renewSessionIfDue();
      expect(fetchMock).not.toHaveBeenCalled();
      clock.mockReturnValue(now + (8 * 3600 - 60) * 1000);
      await renewSessionIfDue();
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).refresh_token).toBe("other-tab-replacement");
      expect(localStorage.getItem("df_refresh_token")).toBe("next-refresh");
      await renewSessionIfDue();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the server-confirmed session after the browser clock jumps forward", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      const claims = btoa(JSON.stringify({ sub: "user", dev: "device", exp: 200 }));
      const token = `header.${claims}.sig`;
      setRefreshToken("refresh", "device");
      setAuthToken(token, 100, 300);
      clock.mockReturnValue(500_000);
      fetchMock.mockResolvedValueOnce(Response.json({
        access_token: token, refresh_token: "replacement", expires_in: 90, session_expires_at: 300,
      }));
      expect(await refreshAuthToken()).toBe(true);
      expect(getRefreshToken()).toBe("replacement");
      expect(nextRenewalDelay()).toBe(72_000);
      expect(localStorage.getItem("df_session_deadline")).toBe("690000");
    } finally {
      clock.mockRestore();
    }
  });

  it("retries a lost rotation response with the same id across reload, then starts a fresh exchange", async () => {
    setRefreshToken("original", "device");
    fetchMock.mockRejectedValueOnce(new TypeError("response lost"));
    expect(await refreshAuthToken()).toBe(false);
    const first = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(first.rotation_id).toMatch(/^[0-9a-f]{32}$/);
    loadStoredRefreshToken();
    fetchMock.mockResolvedValueOnce(tokenResponse());
    expect(await refreshAuthToken()).toBe(true);
    const retry = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retry).toEqual(first);
    fetchMock.mockResolvedValueOnce(tokenResponse());
    expect(await refreshAuthToken()).toBe(true);
    const next = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(next.refresh_token).toBe("next-refresh");
    expect(next.rotation_id).not.toBe(first.rotation_id);
  });

  it("does not renew an inactive background page", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      setRefreshToken("refresh");
      await renewSessionIfDue();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

  it("does not restore a session from a late success after logout", async () => {
    setRefreshToken("old", "old-device");
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const renewal = refreshAuthToken();
    await vi.waitFor(() => expect(finish).toBeDefined());
    clearRefreshToken();
    finish(tokenResponse());
    expect(await renewal).toBe(false);
    expect(localStorage.getItem("df_refresh_token")).toBeNull();
    expect(getAuthToken()).toBeNull();
  });

  it("does not erase a more recent credential on a stale unauthorized response", async () => {
    setRefreshToken("old", "device-1");
    fetchMock.mockImplementationOnce(() => {
      localStorage.setItem("df_refresh_token", "replacement");
      return new Response("{}", { status: 401 });
    });
    expect(await refreshAuthToken()).toBe(false);
    expect(localStorage.getItem("df_refresh_token")).toBe("replacement");
    fetchMock.mockResolvedValueOnce(tokenResponse());
    expect(await refreshAuthToken()).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).refresh_token).toBe("replacement");
  });

  it("never replays a request under another sign-in", async () => {
    setRefreshToken("old", "old-device");
    fetchMock.mockImplementationOnce(() => {
      setRefreshToken("new", "another-device");
      setAuthToken("another-access");
      return new Response("{}", { status: 401 });
    });
    await expect(httpApi.delete("/api/file")).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
