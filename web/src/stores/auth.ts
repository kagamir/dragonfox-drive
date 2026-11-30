/**
 * Auth store: holds the decrypted `master_key` in memory (never persisted)
 * and manages login / register / device-restore flows.
 */

import { defineStore } from "pinia";
import { ref } from "vue";

import { authApi } from "@/api/auth";
import {
  setAuthToken,
  setRefreshToken,
  clearRefreshToken,
  loadStoredRefreshToken,
  getRefreshToken,
  refreshAuthToken,
  renewSessionIfDue,
  onSessionLost,
  trackSession,
  matchesStoredIdentity,
  withSessionLock,
} from "@/api/client";
import type { AuthResponse } from "@/api/types";
import {
  deriveAuthVerifier,
  derivePasswordKey,
  normaliseUsername,
  randomBytes,
  KDF_SALT_BYTES,
  type RawKey,
} from "@/crypto/kdf";
import {
  clearDeviceWrap,
  generateMasterKey,
  getOrCreateDeviceKey,
  loadDeviceId,
  loadDeviceWrap,
  persistDeviceId,
  persistDeviceWrap,
  unwrapMasterKey,
  wrapMasterKey,
} from "@/crypto/keys";
import { ensureCryptoReady } from "@/workers/crypto";

export const useAuthStore = defineStore("auth", () => {
  const isAuthenticated = ref(false);
  const userId = ref<string | null>(null);
  const username = ref<string | null>(null);
  const masterKey = ref<RawKey | null>(null);
  const deviceId = ref<string | null>(null);
  const isRestoring = ref(true);

  // Tracks the in-flight session-restore so the router guard (and anyone
  // else) can await a single shared promise rather than racing the async
  // restore on first navigation. Without this, a page refresh sees
  // `isAuthenticated === false` before the refresh-token exchange completes
  // and incorrectly bounces the user to /login.
  let restoringPromise: Promise<void> | null = null;

  async function saveSession(info: AuthResponse, key: RawKey): Promise<void> {
    await withSessionLock(async () => {
      const wrap = await wrapMasterKey(key, await getOrCreateDeviceKey());
      await persistDeviceWrap(info.user_id, info.username, wrap);
      await persistDeviceId(info.user_id, info.device_id);
      userId.value = info.user_id;
      username.value = info.username;
      deviceId.value = info.device_id;
      masterKey.value = key;
      setRefreshToken(info.tokens.refresh_token, info.device_id);
      setAuthToken(info.tokens.access_token, info.tokens.expires_in, info.tokens.session_expires_at);
      isAuthenticated.value = true;
    });
  }

  async function tryRestoreSession(): Promise<void> {
    try {
      if (!loadStoredRefreshToken()) return;
      const current = trackSession();
      if (!await refreshAuthToken()) return;
      await withSessionLock(async () => {
        if (!current()) return;
        await ensureCryptoReady();
        const stored = await loadDeviceWrap();
        const device = await loadDeviceId();
        if (!matchesStoredIdentity(stored?.userId ?? null, device)) {
          clearRefreshToken();
          setAuthToken(null);
          await forgetSession();
          return;
        }
        if (stored) {
          const key = await unwrapMasterKey(stored.wrap, await getOrCreateDeviceKey());
          if (!current()) return;
          masterKey.value = key;
          userId.value = stored.userId;
          username.value = stored.username;
          deviceId.value = device;
        }
        isAuthenticated.value = true;
      });
    } catch (e) {
      console.warn("Failed to restore session:", e);
    } finally {
      isRestoring.value = false;
    }
  }

  function restoreOnce(): Promise<void> {
    restoringPromise ??= tryRestoreSession().finally(() => { restoringPromise = null; });
    return restoringPromise;
  }

  function ensureSessionRestored(): Promise<void> {
    return isRestoring.value ? restoreOnce() : Promise.resolve();
  }

  async function register(p: { username: string; password: string }): Promise<void> {
    await ensureCryptoReady();
    const normalised = normaliseUsername(p.username);

    // Random per-user KDF salt (non-secret, stored server-side). Carries real
    // per-user entropy so the password hash can't be precomputed against a
    // known username — unlike the previous username-derived salt.
    const kdfSalt = randomBytes(KDF_SALT_BYTES);
    const passwordKey = await derivePasswordKey(p.password, kdfSalt);
    const serverSalt = randomBytes(16);
    const authVerifier = deriveAuthVerifier(passwordKey, serverSalt);

    const master = generateMasterKey();
    const { ciphertext, iv } = await wrapMasterKey(master, passwordKey);

    const res = await authApi.register({
      username: normalised,
      auth_verifier: toHex(authVerifier),
      kdf_salt: toHex(kdfSalt),
      server_salt: toHex(serverSalt),
      encrypted_master_key: toBase64(ciphertext),
      encrypted_master_key_nonce: toBase64(iv),
    });

    await saveSession(res, master);
  }

  async function login(p: { username: string; password: string }): Promise<void> {
    await ensureCryptoReady();
    const normalised = normaliseUsername(p.username);

    const pre = await authApi.prelogin(normalised);
    const passwordKey = await derivePasswordKey(p.password, fromHex(pre.kdf_salt));
    const authVerifier = deriveAuthVerifier(passwordKey, fromHex(pre.server_salt));

    const res = await authApi.login({
      username: normalised,
      auth_verifier: toHex(authVerifier),
    });

    const master = await unwrapMasterKey(
      {
        ciphertext: fromBase64(res.encrypted_master_key),
        iv: fromBase64(res.encrypted_master_key_nonce),
      },
      passwordKey,
    );

    await saveSession(res, master);
  }

  async function renewWhileVisible(): Promise<void> {
    if (document.visibilityState === "hidden" || isRestoring.value || !getRefreshToken()) return;
    if (isAuthenticated.value) {
      await renewSessionIfDue();
    } else {
      // Reconnect in the background without unmounting the current page.
      await restoreOnce();
    }
  }

  async function forgetSession(): Promise<void> {
    isAuthenticated.value = false;
    userId.value = null;
    username.value = null;
    masterKey.value = null;
    deviceId.value = null;
    await clearDeviceWrap();
  }

  // Register before the first refresh, including startup before App mounts.
  onSessionLost(forgetSession);

  async function logout(): Promise<void> {
    const current = trackSession();
    try {
      await authApi.logout();
    } catch {
      // Always complete local sign-out, including when offline or already revoked.
    }
    await withSessionLock(async () => {
      if (!current()) return;
      setAuthToken(null);
      clearRefreshToken();
      await forgetSession();
    });
  }

  return {
    isAuthenticated,
    userId,
    username,
    masterKey,
    deviceId,
    isRestoring,
    tryRestoreSession,
    ensureSessionRestored,
    renewWhileVisible,
    register,
    login,
    logout,
  };
});

// --- encoding helpers (kept local to avoid a separate util import) -------

function toHex(b: Uint8Array): string {
  return Array.from(b)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
