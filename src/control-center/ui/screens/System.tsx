// System screen: doctor health, native OpenCode tier, effective safe role
// table (presence + length badge only — raw instructions are never shown),
// Maestro instances, two-tier retention, and drawer entry points.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import type { ScopeParams } from "../router.js";
import { buildSystemViewModel, formatByteSize } from "../viewmodel/system.js";
import type { SystemViewModel } from "../viewmodel/system.js";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ControlCenterCapabilities } from "../store.js";
import { Banner, EmptyState, ErrorBox, SkeletonRows } from "../components/States.js";
import { TasksLink } from "../components/Links.js";

interface SystemScreenProps {
  snapshot: ControlCenterSnapshot | null;
  capabilities: unknown;
  scope: ScopeParams;
  onOpenFeedback: () => void;
  onOpenExport: () => void;
}

const DOCTOR_REFRESH_COOLDOWN_MS = 2000;

export function SystemSummaryGrid(props: { vm: SystemViewModel }): JSX.Element {
  const { vm } = props;
  const policy = vm.runtimePolicy;
  const rawMs = (value: number | null): string | undefined => (value === null ? undefined : `${value} ms`);
  const rawChars = (value: number | null): string | undefined => (value === null ? undefined : `${value} chars`);
  return (
    <div class="cc-grid">
      <div class="cc-card">
        <h2 class="cc-card-title">Doctor health</h2>
        {!vm.doctor.available ? <EmptyState title="Doctor unavailable" body="Health probe returned nothing on this host." /> : (
          <ul style={{ margin: 0, paddingLeft: "18px" }}>
            <li>{`Service: ${vm.doctor.serviceHealthyLabel}`}</li>
            <li>{`Roles: ${vm.doctor.rolesReadyLabel}`}</li>
            <li>{`OpenCode: ${vm.doctor.opencodeVersionLabel}`}</li>
            <li>{`Models: ${vm.doctor.modelCountLabel}`}</li>
            <li>{`OpenCode v2: ${vm.doctor.v2CompatibleLabel}`}</li>
          </ul>
        )}
      </div>
      <div class="cc-card">
        <h2 class="cc-card-title">Native tier</h2>
        <p style={{ margin: "0 0 8px" }}><span class="cc-badge cc-badge-info">{vm.nativeTierLabel}</span></p>
        <p class="cc-muted" style={{ margin: 0 }}>
          {vm.nativeTier === 1 ? "Tier 1 — managed service session authority." : vm.nativeTier === 2 ? "Tier 2 — standalone durable sessions." : vm.nativeTier === 3 ? "Tier 3 — disk-only, no live session authority." : "Tier not reported by this host."}
        </p>
        <p style={{ margin: "8px 0 0" }}>{`Model catalog: ${vm.modelCatalog.readiness}`}</p>
      </div>
      <div class="cc-card">
        <h2 class="cc-card-title">Retention</h2>
        <p style={{ margin: "0 0 4px" }}>
          <span class="cc-badge cc-badge-hot">{`Hot ${vm.retention.hotLabel}`}</span>{` `}
          <span class="cc-badge cc-badge-cold">{`Cold ${vm.retention.coldLabel}`}</span>
        </p>
        <p style={{ margin: 0 }}>{`Index: ${vm.retention.indexSizeHumanLabel ?? (typeof vm.retention.indexBytes === "number" ? formatByteSize(vm.retention.indexBytes) : vm.retention.indexSizeLabel)} · retained ${vm.retention.totalRetainedLabel} tasks`}</p>
      </div>
      <div class="cc-card" aria-label="Runtime policy">
        <h2 class="cc-card-title">Runtime Policy</h2>
        <ul style={{ margin: 0, paddingLeft: "18px" }}>
          <li>{`Max concurrency: ${policy.maxConcurrencyLabel}`}</li>
          <li title={rawMs(policy.stallThresholdMs)}>{`Stall threshold: ${policy.stallThresholdLabel}`}</li>
          <li title={rawMs(policy.batchDefaultTimeoutMs)}>{`Batch default timeout: ${policy.batchDefaultTimeoutLabel}`}</li>
          <li title={rawMs(policy.waitDefaultTimeoutMs)}>{`Wait heartbeat default: ${policy.waitDefaultTimeoutLabel}`}</li>
          <li>{`Verification repair turns: ${policy.maxVerificationRepairTurnsLabel}`}</li>
          <li title={rawChars(policy.diffMaxChars)}>{`Diff max chars: ${policy.diffMaxCharsLabel}`}</li>
          <li>{`Max retained runs: ${policy.maxRetainedRunsLabel}`}</li>
        </ul>
        {!policy.available ? <p class="cc-muted" style={{ margin: "6px 0 0" }}>Effective limits not reported by /api/config.</p> : null}
      </div>
    </div>
  );
}

export function SystemScreen(props: SystemScreenProps): JSX.Element {
  const [doctor, setDoctor] = useState<unknown>(null);
  const [config, setConfig] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastRefreshRef = useRef(0);
  const [cooling, setCooling] = useState(false);
  const startCooldown = (): void => {
    setCooling(true);
    setTimeout(() => setCooling(false), DOCTOR_REFRESH_COOLDOWN_MS);
  };

  const wsQuery = props.scope.ws ? `?ws=${encodeURIComponent(props.scope.ws)}` : "";

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([
      apiFetch<unknown>("/api/doctor", { signal: controller.signal }).catch(() => null),
      apiFetch<unknown>(`/api/config${wsQuery}`, { signal: controller.signal }).catch(() => null),
    ])
      .then(([doc, cfg]) => {
        if (controller.signal.aborted) return;
        setDoctor(doc);
        setConfig(cfg);
        lastRefreshRef.current = Date.now();
        startCooldown();
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof ApiError ? err.message : "System data is unavailable");
        setLoading(false);
      });
    return () => controller.abort();
  }, [wsQuery]);

  const refreshDoctor = (): void => {
    const now = Date.now();
    if (refreshing || now - lastRefreshRef.current < DOCTOR_REFRESH_COOLDOWN_MS) return;
    setRefreshing(true);
    apiFetch<unknown>("/api/doctor?refresh=1")
      .then((doc) => {
        setDoctor(doc);
        lastRefreshRef.current = Date.now();
        startCooldown();
        setRefreshing(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : "Doctor refresh failed");
        setRefreshing(false);
      });
  };
  const refreshCooling = cooling;

  const vm = useMemo(
    () => buildSystemViewModel(props.snapshot, doctor, config, props.capabilities as ControlCenterCapabilities | null),
    [props.snapshot, doctor, config, props.capabilities],
  );

  if (loading) {
    return (
      <section aria-label="System">
        <div class="cc-section-head"><h1 class="cc-page-title">System</h1></div>
        <SkeletonRows rows={5} label="Loading system health" />
      </section>
    );
  }
  if (error !== null && doctor === null && config === null) {
    return <ErrorBox title="System unavailable" detail={error} />;
  }

  return (
    <section aria-label="System">
      <div class="cc-section-head">
        <h1 class="cc-page-title">System</h1>
        <div class="cc-actions">
          <button type="button" class="cc-btn cc-btn-small" onClick={refreshDoctor} disabled={refreshing || refreshCooling}>
            {refreshing ? "Refreshing…" : "Refresh health"}
          </button>
          <button type="button" class="cc-btn cc-btn-small" onClick={props.onOpenFeedback}>Feedback draft</button>
          <button type="button" class="cc-btn cc-btn-small" onClick={props.onOpenExport}>Export</button>
        </div>
      </div>
      {error !== null ? <Banner tone="error">{error}</Banner> : null}
      {vm.warnings.length > 0 ? (
        <div class="cc-banner cc-banner-warn" role="status">
          {vm.warnings.map((warning) => <p key={warning} style={{ margin: "0 0 4px" }}>{warning}</p>)}
        </div>
      ) : null}

      <SystemSummaryGrid vm={vm} />

      <div class="cc-card">
        <h2 class="cc-card-title">Effective roles (safe summary)</h2>
        {vm.roles.length === 0 ? <EmptyState title="No roles" body="No effective role summaries reported." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Role</th><th>Model</th><th>Variant</th><th>Instructions</th></tr></thead>
              <tbody>
                {vm.roles.map((role) => (
                  <tr key={role.role}>
                    <td data-label="Role"><TasksLink scope={props.scope} patch={{ role: role.role }} title="Show this role's tasks">{role.role}</TasksLink>{role.isCustom ? <span class="cc-badge cc-badge-neutral">custom</span> : null}</td>
                    <td class="cc-mono" data-label="Model">{role.model}</td>
                    <td data-label="Variant">{role.variantExplicitNull
                      ? <span class="cc-muted" title="None configured">—</span>
                      : role.variant ?? <span class="cc-value-missing">Not reported</span>}</td>
                    <td data-label="Instructions">{role.hasInstructions
                      ? <span class="cc-badge cc-badge-info">{role.instructionsBadge}</span>
                      : <span class="cc-muted">Built-in default</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Maestro instances</h2>
        {vm.instances.length === 0 ? <EmptyState title="No instances" body="No Maestro instances in the current snapshot." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Instance</th><th>PID</th><th>Liveness</th><th>Age</th><th>Runtime</th></tr></thead>
              <tbody>
                {vm.instances.map((instance) => (
                  <tr key={instance.instanceId}>
                    <td class="cc-mono" data-label="Instance"><TasksLink scope={props.scope} patch={{ instance: instance.instanceId }} title="Show this session's tasks">{instance.instanceId}</TasksLink></td>
                    <td data-label="PID">{instance.pidLabel}</td>
                    <td data-label="Liveness">{instance.stale
                      ? <span class="cc-badge cc-badge-warn">{instance.liveness}</span>
                      : <span class="cc-badge cc-badge-ok">{instance.liveness}</span>}</td>
                    <td data-label="Age">{instance.ageLabel}</td>
                    <td data-label="Runtime">{instance.runtimeLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
