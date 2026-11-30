import { http } from "./client";
import type {
  AuthResponse,
  LoginRequest,
  PreloginResponse,
  RegisterRequest,
} from "./types";

export const authApi = {
  register: (body: RegisterRequest) =>
    http.post<AuthResponse>("/api/auth/register", body, { token: null }),

  prelogin: (username: string) =>
    http.post<PreloginResponse>("/api/auth/prelogin", { username }, { token: null }),

  login: (body: LoginRequest) =>
    http.post<AuthResponse>("/api/auth/login", body, { token: null }),

  logout: (): Promise<void> =>
    http.post<{ ok: boolean }>("/api/auth/logout").then(() => undefined),
};
