// Hash router for the Maestro Control Center UI.
// Routes: #/overview, #/tasks, #/tasks/:id?tab=..., #/performance,
// #/recovery, #/system. Scope params (ws, instance, range, q) are preserved
// across section switches via buildHash.

export type Section = "overview" | "tasks" | "performance" | "recovery" | "system";

export const SECTIONS: Section[] = ["overview", "tasks", "performance", "recovery", "system"];

export interface ScopeParams {
  ws?: string;
  instance?: string;
  range?: string;
  q?: string;
  role?: string;
  model?: string;
  status?: string;
  batch?: string;
  skill?: string;
  attemptModel?: string;
  attemptStatus?: string;
}

export const SCOPE_KEYS = ["ws", "instance", "range", "q", "role", "model", "status", "batch", "skill", "attemptModel", "attemptStatus"] as const;

/** Merge a patch into a scope, dropping empty/undefined values. */
export function withScope(scope: ScopeParams, patch: Partial<ScopeParams>): ScopeParams {
  const next: ScopeParams = { ...scope, ...patch };
  for (const key of SCOPE_KEYS) {
    const v = next[key];
    if (v === undefined || v === "") delete next[key];
  }
  return next;
}

/** Serialize a scope to URLSearchParams (stable key order). */
export function scopeToParams(scope: ScopeParams): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of SCOPE_KEYS) {
    const v = scope[key];
    if (v) params.set(key, v);
  }
  return params;
}

export interface Route {
  section: Section;
  taskId?: string;
  tab?: string;
  scope: ScopeParams;
}

export const DEFAULT_ROUTE: Route = { section: "overview", scope: {} };

function isSection(value: string): value is Section {
  return (SECTIONS as string[]).includes(value);
}

function cleanParam(value: string | null): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readScope(params: URLSearchParams): ScopeParams {
  const scope: ScopeParams = {};
  for (const key of SCOPE_KEYS) {
    const value = cleanParam(params.get(key));
    if (value !== undefined) scope[key] = value;
  }
  return scope;
}

/** Parse a location hash (or bare hash string) into a Route. Never throws. */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryIndex = raw.indexOf("?");
  const pathPart = (queryIndex >= 0 ? raw.slice(0, queryIndex) : raw).trim();
  const queryPart = queryIndex >= 0 ? raw.slice(queryIndex + 1) : "";
  const params = new URLSearchParams(queryPart);
  const scope = readScope(params);
  const tab = cleanParam(params.get("tab"));
  const segments = pathPart.split("/").filter((part) => part.length > 0);

  if (segments.length === 0) return { ...DEFAULT_ROUTE, scope };
  const [first, second] = segments;
  if (first === "tasks") {
    if (second !== undefined && second.length > 0) {
      let decodedSecond = second;
      try { decodedSecond = decodeURIComponent(second); } catch { decodedSecond = second; }
      const route: Route = { section: "tasks", scope, taskId: decodedSecond };
      if (tab !== undefined) route.tab = tab;
      return route;
    }
    return { section: "tasks", scope };
  }
  if (first !== undefined && isSection(first)) return { section: first, scope };
  return { ...DEFAULT_ROUTE, scope };
}

/** Serialize a Route back to a hash string including scope params. */
export function buildHash(route: Route): string {
  const params = scopeToParams(route.scope);
  if (route.taskId !== undefined && route.tab) params.set("tab", route.tab);
  let path = `#/${route.section}`;
  if (route.section === "tasks" && route.taskId) {
    path += `/${encodeURIComponent(route.taskId)}`;
  }
  const query = params.toString();
  return query.length > 0 ? `${path}?${query}` : path;
}

/** Switch section while preserving the current scope params. */
export function sectionHash(section: Section, from: Route): string {
  return buildHash({ section, scope: from.scope });
}

export function getCurrentRoute(): Route {
  if (typeof window === "undefined" || typeof window.location === "undefined") {
    return { ...DEFAULT_ROUTE, scope: {} };
  }
  return parseHash(window.location.hash);
}

export interface NavigateOptions {
  replace?: boolean;
}

const routeListeners = new Set<(route: Route) => void>();
let inAppNavigationCount = 0;

function notifyRouteChange(route: Route): void {
  for (const listener of routeListeners) listener(route);
}

/** True once this app session has pushed at least one in-app history entry. */
export function hasInAppHistory(): boolean {
  return inAppNavigationCount > 0;
}

export function navigate(route: Route, options?: NavigateOptions): void {
  if (typeof window === "undefined") return;
  const hash = buildHash(route);
  if (options?.replace === true && typeof window.history?.replaceState === "function") {
    const pathname = window.location.pathname ?? "/";
    const search = window.location.search ?? "";
    try {
      window.history.replaceState(window.history.state ?? null, "", `${pathname}${search}${hash}`);
    } catch {
      window.location.hash = hash;
      return;
    }
    notifyRouteChange(route);
    return;
  }
  inAppNavigationCount++;
  window.location.hash = hash;
}

/** Subscribe to hash changes. Returns an unsubscribe function. */
export function subscribeToRoute(listener: (route: Route) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  routeListeners.add(listener);
  const onChange = (): void => {
    inAppNavigationCount++;
    listener(getCurrentRoute());
  };
  window.addEventListener("hashchange", onChange);
  return () => {
    routeListeners.delete(listener);
    window.removeEventListener("hashchange", onChange);
  };
}
