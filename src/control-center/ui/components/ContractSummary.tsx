// Pure output-contract display for a task detail. All contract data and error
// text render as Preact text nodes (escaped, never HTML).
import type { JSX } from "preact";
import type { DetailContract } from "../detail-types.js";

function prettyContractData(data: Record<string, unknown> | undefined): string {
  try {
    return JSON.stringify(data ?? null, null, 2) ?? "null";
  } catch {
    return "Unable to render contract data";
  }
}

export function ContractSummary({ contract }: { contract?: DetailContract | null }): JSX.Element | null {
  if (contract == null) return null;
  const errors = contract.errors ?? [];
  if (contract.ok) {
    return (
      <div class="cc-card">
        <h3 class="cc-card-title">Output Contract</h3>
        <p style={{ margin: "0 0 8px" }}>
          <span class="cc-badge cc-badge-ok">Output contract passed</span>
        </p>
        {contract.dataOmitted === true && contract.data === undefined ? (
          <p class="cc-muted" style={{ margin: 0 }}>
            Contract output exceeded the 32 KB retention cap and was omitted from the index; inspect task logs for the full JSON.
          </p>
        ) : (
          <details class="cc-details">
            <summary class="cc-details-summary">Contract output data</summary>
            <pre class="cc-log-capped cc-mono">{prettyContractData(contract.data)}</pre>
          </details>
        )}
      </div>
    );
  }
  return (
    <div class="cc-card">
      <h3 class="cc-card-title">Output Contract</h3>
      <p style={{ margin: "0 0 8px" }}>
        <span class="cc-badge cc-badge-error">Output contract failed</span>
        {errors.length > 0 ? (
          <span class="cc-muted">{` · ${errors.length} error${errors.length === 1 ? "" : "s"}`}</span>
        ) : null}
      </p>
      {errors.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: "18px" }}>
          {errors.map((error, index) => (
            <li key={`${error.path}-${index}`}>
              <code class="cc-mono">{error.path}</code>
              <span>{` — ${error.message}`}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p class="cc-muted" style={{ margin: 0 }}>No error details recorded.</p>
      )}
    </div>
  );
}
