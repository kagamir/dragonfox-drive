import { createRouter, createWebHashHistory, type RouteRecordRaw } from "vue-router";

import { useAuthStore } from "@/stores/auth";
import { useConfigStore } from "@/stores/config";

const routes: RouteRecordRaw[] = [
  {
    path: "/",
    redirect: "/drive",
  },
  {
    path: "/login",
    name: "login",
    component: () => import("@/views/LoginView.vue"),
    meta: { public: true },
  },
  {
    path: "/register",
    name: "register",
    component: () => import("@/views/RegisterView.vue"),
    meta: { public: true },
  },
  {
    path: "/drive",
    name: "drive",
    component: () => import("@/views/DriveView.vue"),
    props: route => ({
      mount: typeof route.query.mount === "string" ? route.query.mount : undefined,
      folder: typeof route.query.folder === "string" ? route.query.folder : undefined,
    }),
    meta: { requiresAuth: true },
  },
  {
    path: "/external/:id?",
    redirect: route => ({ name: "drive", query: route.params.id ? { mount: route.params.id } : {} }),
  },
  {
    path: "/shares",
    name: "shares",
    component: () => import("@/views/SharesView.vue"),
    meta: { requiresAuth: true },
  },
  {
    path: "/settings",
    name: "settings",
    component: () => import("@/views/SettingsView.vue"),
    props: route => ({ openLibraries: route.query.tab === "libraries" }),
    meta: { requiresAuth: true },
  },
  {
    path: "/s/:shareId",
    name: "share",
    component: () => import("@/views/ShareView.vue"),
    meta: { public: true },
  },
  {
    path: "/:pathMatch(.*)*",
    name: "not-found",
    component: () => import("@/views/NotFoundView.vue"),
  },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior() {
    return { top: 0 };
  },
});

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  // Wait for the initial session restore so we don't mistake an in-flight
  // refresh-token exchange for an unauthenticated state. This is what keeps
  // a plain page refresh from bouncing to /login when the user is in fact
  // still logged in.
  await auth.ensureSessionRestored();
  if (to.meta.requiresAuth && !auth.isAuthenticated) {
    return { name: "login", query: { redirect: to.fullPath } };
  }
  if (to.meta.public && auth.isAuthenticated && to.name !== "share") {
    return { name: "drive" };
  }
  // Hide the register page once the server reports registration is closed. We
  // only redirect when the flag has actually loaded, so an in-flight fetch on
  // first paint doesn't bounce the user away.
  if (to.name === "register") {
    const config = useConfigStore();
    if (config.loaded && !config.allowRegistration) {
      return { name: "login" };
    }
  }
  return true;
});
