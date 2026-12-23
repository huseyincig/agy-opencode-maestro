// Application shell: sticky scope/health top bar, 5-section left rail,
// content main, sticky status bar. Consumes only P04 .cc-* classes.
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import type { ConnectionState } from "../api";
import type { Route, Section } from "../router";
import { buildHash } from "../router";
import { formatClock, shortId } from "../format";

export interface NavCount {
  section: Section;
  count: number;
}

interface ShellProps {
  route: Route;
  connection: ConnectionState;
  lastSyncAtMs: number | null;
  workspaces: string[];
  instances: string[];
  /** Optional human labels (workspace folder name / session short id) keyed by id. */
  workspaceLabels?: Record<string, string>;
  instanceLabels?: Record<string, string>;
  ranges: string[];
  search: string;
  attentionCount: number;
  statusNote: string;
  onScopeChange: (scope: Partial<Route["scope"]>) => void;
  onSearch: (q: string) => void;
  onNavigate: (section: Section) => void;
  children: ComponentChildren;
}

const NAV: Array<{ id: Section; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "tasks", label: "Tasks" },
  { id: "performance", label: "Performance" },
  { id: "recovery", label: "Recovery" },
  { id: "system", label: "System" },
];

const RANGE_LABELS: Record<string, string> = {
  all: "All time",
  "1h": "Last 1h",
  "24h": "Last 24h",
  "7d": "Last 7d",
};

function badgeClass(connection: ConnectionState): string {
  if (connection === "live") return "cc-live-badge cc-is-live";
  if (connection === "reconnecting") return "cc-live-badge cc-is-reconnecting";
  if (connection === "stale") return "cc-live-badge cc-is-stale";
  return "cc-live-badge cc-is-offline";
}

function badgeText(connection: ConnectionState): string {
  if (connection === "live") return "LIVE";
  if (connection === "reconnecting") return "RECONNECTING — showing last snapshot";
  if (connection === "stale") return "STALE";
  return "OFFLINE";
}

export function Shell(props: ShellProps): JSX.Element {
  const searchRef = useRef<HTMLInputElement>(null);
  const [searchDraft, setSearchDraft] = useState(props.search);
  const searchDraftRef = useRef(searchDraft);
  searchDraftRef.current = searchDraft;
  const searchFocusedRef = useRef(false);
  const onSearchRef = useRef(props.onSearch);
  onSearchRef.current = props.onSearch;
  const latestSearchRef = useRef(props.search);
  latestSearchRef.current = props.search;
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!searchFocusedRef.current || searchDraftRef.current.trim() !== props.search) {
      setSearchDraft(props.search);
    }
  }, [props.search]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const inField = target !== null && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA");
      if (e.key === "/" && !inField) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && document.activeElement === searchRef.current) {
        if (debounceRef.current !== null) {
          clearTimeout(debounceRef.current);
          debounceRef.current = null;
        }
        setSearchDraft("");
        onSearchRef.current("");
        searchRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, []);

  const handleSearchInput = (e: Event): void => {
    const value = (e.target as HTMLInputElement).value;
    setSearchDraft(value);
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      if (value !== latestSearchRef.current) onSearchRef.current(value);
    }, 250);
  };

  const { route } = props;

  return (
    <div class="cc-root">
      <a
        class="cc-skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          const main = typeof document !== "undefined" ? document.getElementById("main") : null;
          main?.focus();
        }}
      >
        Skip to content
      </a>
      <header class="cc-topbar">
        <div class="cc-topbar-group">
          <span class="cc-brand">Maestro Control Center</span>
        </div>
        <div class="cc-topbar-group">
          <label class="cc-visually-hidden" htmlFor="cc-ws">Workspace</label>
          <select
            id="cc-ws"
            class="cc-scope-select"
            value={route.scope.ws ?? ""}
            onChange={(e) => props.onScopeChange({ ws: (e.target as HTMLSelectElement).value || undefined })}
          >
            <option value="">All workspaces</option>
            {props.workspaces.map((w) => (
              <option key={w} value={w}>{props.workspaceLabels?.[w] ?? w}</option>
            ))}
          </select>
          <label class="cc-visually-hidden" htmlFor="cc-instance">Instance</label>
          <select
            id="cc-instance"
            class="cc-scope-select"
            value={route.scope.instance ?? ""}
            onChange={(e) => props.onScopeChange({ instance: (e.target as HTMLSelectElement).value || undefined })}
          >
            <option value="">All AGY sessions</option>
            {props.instances.map((i) => (
              <option key={i} value={i}>{props.instanceLabels?.[i] ?? shortId(i)}</option>
            ))}
          </select>
          <label class="cc-visually-hidden" htmlFor="cc-range">Range</label>
          <select
            id="cc-range"
            class="cc-scope-select"
            value={route.scope.range ?? "all"}
            onChange={(e) => props.onScopeChange({ range: (e.target as HTMLSelectElement).value || undefined })}
          >
            {props.ranges.map((r) => (
              <option key={r} value={r}>{RANGE_LABELS[r] ?? r}</option>
            ))}
          </select>
        </div>
        <div class="cc-topbar-group">
          <label class="cc-visually-hidden" htmlFor="cc-search">Search tasks</label>
          <input
            id="cc-search"
            ref={searchRef}
            class="cc-search"
            type="search"
            placeholder="Search (/ to focus)"
            value={searchDraft}
            onFocus={() => { searchFocusedRef.current = true; }}
            onBlur={() => { searchFocusedRef.current = false; }}
            onInput={handleSearchInput}
          />
          <span class={badgeClass(props.connection)} role="status">{badgeText(props.connection)}</span>
          <span class="cc-readonly-badge">Read-Only</span>
        </div>
      </header>

      <div class="cc-shell">
        <nav class="cc-nav" aria-label="Sections">
          {NAV.map((item) => {
            const href = buildHash({ section: item.id, scope: route.scope });
            const active = route.section === item.id;
            return (
              <a
                key={item.id}
                href={href}
                class={active ? "cc-nav-link cc-is-active" : "cc-nav-link"}
                aria-current={active ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  props.onNavigate(item.id);
                }}
              >
                {item.label}
              </a>
            );
          })}
        </nav>
        <main class="cc-main" id="main" tabIndex={-1}>
          {props.children}
        </main>
      </div>

      <footer class="cc-statusbar" aria-label="Runtime status">
        <span class="cc-status-item">{badgeText(props.connection)}</span>
        <span class="cc-status-item">Attention: {props.attentionCount}</span>
        <span class="cc-status-item">{props.statusNote}</span>
        <span class="cc-status-item">
          {props.lastSyncAtMs === null
            ? "Sync time unknown"
            : `Synced ${formatClock(props.lastSyncAtMs)} (local)`}
        </span>
      </footer>
    </div>
  );
}
