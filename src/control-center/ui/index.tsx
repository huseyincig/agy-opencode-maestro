// Control Center application entry: bootstrap-code auth exchange,
// capabilities/snapshot load, SSE stream, Shell chrome, five sections,
// theme, and drawers. SSR-safe: render never touches the DOM; the app
// mounts into #app only when `document` exists.
import { useEffect, useState } from "preact/hooks";
import { render } from "preact";
import type { JSX } from "preact";
import { ApiError, apiFetch, clearCsrfToken, connectEventStream, getCsrfToken, hydrateCsrfToken, setCsrfToken } from "./api.js";
import type { ConnectionState } from "./api.js";
import { buildHash, getCurrentRoute, hasInAppHistory, navigate, subscribeToRoute } from "./router.js";
import type { Route } from "./router.js";
import { createInFlightCoalescer } from "./live-refresh.js";
import { controlCenterStore, useControlCenterStore } from "./store.js";
import type { ControlCenterCapabilities } from "./store.js";
import type { ControlCenterSnapshot, SnapshotDelta } from "../snapshot/types.js";
import { Shell } from "./components/Shell.js";
import { Banner, ErrorBox, SkeletonRows } from "./components/States.js";
import { OverviewScreen } from "./screens/Overview.js";
import { TasksScreen } from "./screens/Tasks.js";
import { TaskDetailScreen } from "./screens/TaskDetail.js";
import { PerformanceScreen } from "./screens/Performance.js";
import { RecoveryScreen } from "./screens/Recovery.js";
import { SystemScreen } from "./screens/System.js";
import { CollaborationDrawer, ExportDrawer, FeedbackDraftDrawer } from "./components/Drawers.js";

type DrawerState =
  | { kind: "collab"; groupId: string }
  | { kind: "feedback" }
  | { kind: "export" };

const RANGES = ["all", "1h", "24h", "7d"];

function extractBootstrapCode(hash: string): string | null {
  const prefix = "#bootstrap=";
  if (!hash.startsWith(prefix)) return null;
  const code = hash.slice(prefix.length).trim();
  return code.length > 0 ? code : null;
}

async function exchangeBootstrapCode(code: string): Promise<void> {
  const response = await fetch("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Maestro-CSRF": "1" },
    credentials: "same-origin",
    body: JSON.stringify({ code }),
  });
  const payload = (await response.json().catch(() => null)) as {
    csrfToken?: string;
    error?: string | { code?: string; message?: string };
  } | null;
  if (!response.ok) {
    const nested = payload?.error !== null && typeof payload?.error === "object" ? payload.error : null;
    const message = nested?.message ?? (typeof payload?.error === "string" ? payload.error : `Exchange failed (${response.status})`);
    throw new ApiError(response.status, message, nested?.code);
  }
  if (payload && typeof payload.csrfToken === "string" && payload.csrfToken.length > 0) {
    setCsrfToken(payload.csrfToken);
  }
}

function clearBootstrapFragment(): void {
  if (typeof window === "undefined" || typeof window.history === "undefined") return;
  window.history.replaceState(null, "", `${window.location.pathname}#/overview`);
}

function isSnapshotPayload(data: unknown): data is ControlCenterSnapshot {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return typeof record.seq === "number" && Array.isArray(record.tasks);
}

export function ControlCenterApp(): JSX.Element {
  const state = useControlCenterStore(controlCenterStore);
  const [route, setRoute] = useState<Route>(() => getCurrentRoute());
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastSyncAtMs, setLastSyncAtMs] = useState<number | null>(null);
  const [shutdownNotice, setShutdownNotice] = useState(false);
  const [everLive, setEverLive] = useState(false);
  const [bootNonce, setBootNonce] = useState(0);

  useEffect(() => subscribeToRoute(setRoute), []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const theme = state.theme;
    if (theme === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
  }, [state.theme]);

  useEffect(() => {
    let cancelled = false;
    controlCenterStore.setError(null);
    const boot = async (): Promise<void> => {
      const initialHash = typeof window !== "undefined" ? window.location.hash : "";
      const fragmentCode = extractBootstrapCode(initialHash);
      if (fragmentCode !== null) {
        try {
          await exchangeBootstrapCode(fragmentCode);
        } catch (err) {
          if (!cancelled) {
            const message = err instanceof ApiError ? err.message : "Bootstrap exchange failed";
            if (message.toLowerCase().includes("locked")) controlCenterStore.setAuthState("locked");
            else {
              controlCenterStore.setAuthState("unauthenticated");
              setFormError(message);
            }
          }
        } finally {
          clearBootstrapFragment();
        }
      }
      if (cancelled) return;
      try {
        const [capabilities, snapshot] = await Promise.all([
          apiFetch<ControlCenterCapabilities>("/api/capabilities"),
          apiFetch<ControlCenterSnapshot>("/api/snapshot"),
        ]);
        if (cancelled) return;
        if (getCsrfToken() === null) {
          // Only 401 matters here; other failures are retried by the event stream.
          await hydrateCsrfToken().catch((err: unknown) => {
            if (err instanceof ApiError && err.status === 401) throw err;
          });
          if (cancelled) return;
        }
        controlCenterStore.setCapabilities(capabilities);
        controlCenterStore.setSnapshot(snapshot);
        controlCenterStore.setAuthState("authenticated");
        controlCenterStore.setConnectionState("reconnecting");
        setLastSyncAtMs(snapshot.asOf);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          const message = err.message.toLowerCase().includes("locked")
            ? "locked"
            : "unauthenticated";
          controlCenterStore.setAuthState(message === "locked" ? "locked" : "unauthenticated");
        } else {
          controlCenterStore.setError(err instanceof ApiError ? err.message : "Control Center is unreachable");
          controlCenterStore.setConnectionState("offline");
        }
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [bootNonce]);

  useEffect(() => {
    if (state.authState !== "authenticated" || typeof window === "undefined") return;
    const refetchSnapshot = createInFlightCoalescer(async () => {
      try {
        const snapshot = await apiFetch<ControlCenterSnapshot>("/api/snapshot");
        controlCenterStore.setSnapshot(snapshot);
        setLastSyncAtMs(snapshot.asOf);
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 401) {
          clearCsrfToken();
          controlCenterStore.setAuthState("unauthenticated");
        } else {
          controlCenterStore.setConnectionState("offline");
        }
      }
    });
    const refreshCsrf = (): void => { void hydrateCsrfToken().catch(() => {}); };
    let wasLive = false;
    const handle = connectEventStream("/api/events", {
      onDelta: (data: unknown) => {
        if (data === null || data === undefined) return;
        try {
          if (isSnapshotPayload(data)) {
            // Full SSE snapshot events are authoritative; a server restart may
            // legitimately reset seq (e.g. 500 -> 1).
            controlCenterStore.setSnapshot(data, { authoritative: true });
            setLastSyncAtMs(data.asOf);
            if (!getCsrfToken()) refreshCsrf();
          } else {
            controlCenterStore.applyDelta(data as SnapshotDelta);
            const current = controlCenterStore.getState();
            if (current.error !== null) void refetchSnapshot();
            else if (current.snapshot) setLastSyncAtMs(current.snapshot.asOf);
          }
        } catch {
          void refetchSnapshot();
        }
      },
      onResync: () => { void refetchSnapshot(); },
      onStateChange: (next: ConnectionState) => {
        controlCenterStore.setConnectionState(next);
        if (next === "live") {
          // A restart or another tab may have replaced the token while disconnected.
          if (wasLive) refreshCsrf();
          wasLive = true;
          setEverLive(true);
          setShutdownNotice(false);
        }
        if (next === "offline") setShutdownNotice(true);
      },
      onAuthExpired: () => {
        clearCsrfToken();
        controlCenterStore.setAuthState("unauthenticated");
      },
    });
    return () => handle.disconnect();
  }, [state.authState]);

  if (state.authState === "checking") {
    return (
      <div class="cc-root">
        <div class="cc-main">
          {state.error !== null ? (
            <div class="cc-card">
              <ErrorBox title="Control Center unavailable" detail={state.error} />
              <button
                type="button"
                class="cc-btn cc-btn-small"
                onClick={() => {
                  controlCenterStore.setError(null);
                  setBootNonce((n) => n + 1);
                }}
              >
                Retry
              </button>
            </div>
          ) : (
            <SkeletonRows rows={5} label="Checking session" />
          )}
        </div>
      </div>
    );
  }

  if (state.authState === "locked") {
    return (
      <div class="cc-root">
        <main class="cc-main" aria-label="Locked out">
          <div class="cc-card">
            <h1 class="cc-page-title">Bootstrap locked</h1>
            <div class="cc-error-box" role="alert">
              <p style={{ margin: 0 }}>Too many failed bootstrap attempts — bootstrap exchange is temporarily locked. Wait for the cooldown to expire and try again, or reissue a fresh code from the Control Center process.</p>
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (state.authState === "unauthenticated") {
    const submit = (e: Event): void => {
      e.preventDefault();
      const trimmed = code.trim();
      if (trimmed.length === 0 || submitting) return;
      setSubmitting(true);
      setFormError(null);
      exchangeBootstrapCode(trimmed)
        .then(() => {
          setCode("");
          setSubmitting(false);
          return Promise.all([
            apiFetch<ControlCenterCapabilities>("/api/capabilities"),
            apiFetch<ControlCenterSnapshot>("/api/snapshot"),
          ]);
        })
        .then(([capabilities, snapshot]) => {
          controlCenterStore.setCapabilities(capabilities);
          controlCenterStore.setSnapshot(snapshot);
          controlCenterStore.setAuthState("authenticated");
          controlCenterStore.setConnectionState("reconnecting");
          setLastSyncAtMs(snapshot.asOf);
        })
        .catch((err: unknown) => {
          setSubmitting(false);
          const message = err instanceof ApiError ? err.message : "Sign-in failed";
          if (message.toLowerCase().includes("locked")) controlCenterStore.setAuthState("locked");
          else setFormError(message);
        });
    };
    return (
      <div class="cc-root">
        <main class="cc-main" aria-label="Sign in">
          <div class="cc-card">
            <h1 class="cc-page-title">Maestro Control Center</h1>
            <p class="cc-muted">Paste the one-time bootstrap code printed by the Control Center process. It works over port-forwarded sessions too.</p>
            <form onSubmit={submit}>
              <label class="cc-visually-hidden" htmlFor="cc-bootstrap-code">Bootstrap code</label>
              <input
                id="cc-bootstrap-code"
                class="cc-input"
                type="text"
                autocomplete="off"
                spellcheck={false}
                placeholder="Paste bootstrap code"
                value={code}
                onInput={(e) => setCode((e.target as HTMLInputElement).value)}
              />
              <p style={{ marginTop: "12px" }}>
                <button type="submit" class="cc-btn cc-btn-primary" disabled={submitting || code.trim().length === 0}>
                  {submitting ? "Signing in…" : "Sign in"}
                </button>
              </p>
            </form>
            {formError !== null ? <ErrorBox title="Sign-in failed" detail={formError} /> : null}
            <p class="cc-token-note">Codes are single-use and expire; repeated failures trigger a temporary lockout cooldown — wait or reissue a fresh code.</p>
          </div>
        </main>
      </div>
    );
  }

  const snapshot = state.snapshot;
  const workspaces = (snapshot?.workspaces ?? []).map((w) => w.workspaceId).sort();
  const workspaceLabels: Record<string, string> = {};
  for (const w of snapshot?.workspaces ?? []) {
    if (w.label) workspaceLabels[w.workspaceId] = `${w.label} (${w.taskCount})`;
  }
  const instances = (snapshot?.instances ?? []).map((i) => i.instanceId).sort();
  const attentionCount = snapshot?.attention?.length ?? snapshot?.attentionItems?.length ?? 0;
  const statusNote = snapshot !== null
    ? `Instances ${snapshot.instances.length} · Hot ${snapshot.retentionStats.hotCount} / Cold ${snapshot.retentionStats.coldCount}`
    : "Snapshot not loaded";

  const selectTask = (taskId: string): void => {
    navigate({ section: "tasks", taskId, scope: route.scope });
  };

  const goBack = (): void => {
    if (typeof window !== "undefined" && hasInAppHistory() && typeof window.history?.back === "function") {
      window.history.back();
      return;
    }
    navigate({ section: "tasks", scope: route.scope });
  };

  const scopeWithout = (patch: Partial<Route["scope"]>): Route["scope"] => {
    const next: Route["scope"] = { ...route.scope, ...patch };
    for (const key of Object.keys(next) as Array<keyof Route["scope"]>) {
      if (next[key] === undefined || next[key] === "") delete next[key];
    }
    return next;
  };

  return (
    <Shell
      route={route}
      connection={state.connectionState === "shutdown" ? "offline" : state.connectionState}
      lastSyncAtMs={lastSyncAtMs}
      workspaces={workspaces}
      workspaceLabels={workspaceLabels}
      instances={instances}
      ranges={RANGES}
      search={route.scope.q ?? ""}
      attentionCount={attentionCount}
      statusNote={statusNote}
      onScopeChange={(patch) => navigate({ section: route.section, taskId: route.taskId, tab: route.tab, scope: scopeWithout(patch) })}
      onSearch={(q) => navigate({ section: route.section, taskId: route.taskId, tab: route.tab, scope: scopeWithout({ q: q || undefined }) }, { replace: true })}
      onNavigate={(section) => navigate({ section, scope: route.scope })}
    >
      {shutdownNotice && everLive ? (
        <Banner tone="error">Server is shutting down — showing the last snapshot. No live updates until it restarts.</Banner>
      ) : null}
      {state.error !== null ? <Banner tone="error">{state.error}</Banner> : null}
      {snapshot !== null && snapshot.degraded === true ? (
        <Banner tone="info">Partial data — some sources were unavailable for this snapshot.</Banner>
      ) : null}
      {route.section === "overview" ? (
        <OverviewScreen
          snapshot={snapshot}
          scope={route.scope}
          onSelectTask={selectTask}
          onOpenCollab={(groupId: string) => setDrawer({ kind: "collab", groupId })}
        />
      ) : null}
      {route.section === "tasks" && !route.taskId ? (
        <TasksScreen snapshot={snapshot} scope={route.scope} onSelectTask={selectTask} />
      ) : null}
      {route.section === "tasks" && route.taskId ? (
        <TaskDetailScreen
          taskId={route.taskId}
          tab={route.tab}
          snapshot={snapshot}
          scope={route.scope}
          onChangeTab={(tab) => navigate({ section: "tasks", taskId: route.taskId, tab, scope: route.scope })}
          onSelectTask={selectTask}
          onBack={goBack}
          onOpenCollab={(groupId: string) => setDrawer({ kind: "collab", groupId })}
        />
      ) : null}
      {route.section === "performance" ? (
        <PerformanceScreen snapshot={snapshot} scope={route.scope} onSelectTask={selectTask} />
      ) : null}
      {route.section === "recovery" ? (
        <RecoveryScreen snapshot={snapshot} scope={route.scope} onSelectTask={selectTask} />
      ) : null}
      {route.section === "system" ? (
        <SystemScreen
          snapshot={snapshot}
          capabilities={state.capabilities}
          scope={route.scope}
          onOpenFeedback={() => setDrawer({ kind: "feedback" })}
          onOpenExport={() => setDrawer({ kind: "export" })}
        />
      ) : null}
      {drawer?.kind === "collab" ? (
        <CollaborationDrawer groupId={drawer.groupId} onClose={() => setDrawer(null)} />
      ) : null}
      {drawer?.kind === "feedback" ? <FeedbackDraftDrawer onClose={() => setDrawer(null)} /> : null}
      {drawer?.kind === "export" ? <ExportDrawer onClose={() => setDrawer(null)} scope={route.scope} /> : null}
      <span class="cc-visually-hidden">{buildHash(route)}</span>
    </Shell>
  );
}

if (typeof document !== "undefined") {
  const mount = document.getElementById("app");
  if (mount !== null) render(<ControlCenterApp />, mount);
}
