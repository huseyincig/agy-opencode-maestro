import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { sanitizeFeedbackText } from "../../feedback.js";
import { assertNoForbiddenSecrets } from "../security/project.js";
import { buildRedactedExportSnapshot } from "./json.js";

// Static self-contained HTML export (P03 §3.4): rendered server-side with
// preact h() (no JSX file needed), zero script tags, zero external URLs,
// T0/T1 only — T2 paths, T3 messages/diffs and T4 secrets are stripped by
// buildRedactedExportSnapshot before rendering. All snapshot text reaches
// the page as preact text children, which are HTML-escaped by the renderer.

export interface HtmlExportOptions {
  title?: string;
  scope?: string;
}

export interface HtmlExportResult {
  filename: string;
  contentType: "text/html; charset=utf-8";
  body: string;
}

const DEFAULT_TITLE = "Maestro Control Center Export";
const MAX_RENDER_NODES = 2_000;
const MAX_RENDER_DEPTH = 16;

const CSS = [
  "body{font-family:system-ui,sans-serif;margin:2rem;color:#111;background:#fff}",
  "main{max-width:64rem;margin:0 auto}",
  "h1{font-size:1.4rem}",
  "dl{display:grid;grid-template-columns:max-content 1fr;gap:0.25rem 1rem}",
  "dt{font-weight:600}",
  "dd{margin:0;overflow-wrap:anywhere}",
  "ul{margin:0.25rem 0;padding-left:1.25rem}",
  "section{border-top:1px solid #ccc;padding-top:1rem}",
].join("\n");

interface RenderBudget {
  nodes: number;
  truncated: boolean;
}

type VNode = ReturnType<typeof h>;

function renderValue(value: unknown, budget: RenderBudget, depth: number): VNode {
  budget.nodes += 1;
  if (budget.nodes > MAX_RENDER_NODES || depth > MAX_RENDER_DEPTH) {
    budget.truncated = true;
    return h("span", null, "[Truncated]");
  }
  if (value === null || value === undefined) return h("span", null, "null");
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return h("span", null, String(value));
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return h("span", null, "[]");
    return h(
      "ul",
      null,
      value.map((item) => h("li", null, renderValue(item, budget, depth + 1))),
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return h("span", null, "{}");
    const children: VNode[] = [];
    for (const [key, child] of entries) {
      children.push(h("dt", null, key));
      children.push(h("dd", null, renderValue(child, budget, depth + 1)));
    }
    return h("dl", null, children);
  }
  return h("span", null, String(value));
}

function safeTitle(raw: string | undefined): string {
  if (!raw || !raw.trim()) return DEFAULT_TITLE;
  const cleaned = sanitizeFeedbackText(raw).replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned || DEFAULT_TITLE;
}

function exportFilename(scope: string | undefined): string {
  const slug = (scope ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = "maestro-control-center-export";
  return slug ? `${base}-${slug}.html` : `${base}.html`;
}

export function buildHtmlExport(snapshot: unknown, opts: HtmlExportOptions = {}): HtmlExportResult {
  const safe = buildRedactedExportSnapshot(snapshot, { includeT2: false });
  assertNoForbiddenSecrets(safe);
  const title = safeTitle(opts.title);
  const budget: RenderBudget = { nodes: 0, truncated: false };
  const tree = h(
    "html",
    { lang: "en" },
    h(
      "head",
      null,
      h("meta", { charset: "utf-8" }),
      h("title", null, title),
      h("style", null, CSS),
    ),
    h(
      "body",
      null,
      h(
        "main",
        null,
        h("h1", null, title),
        h("section", null, renderValue(safe, budget, 0)),
        budget.truncated ? h("p", null, "Export truncated to fit static report bounds.") : null,
      ),
    ),
  );
  const body = `<!DOCTYPE html>\n${renderToString(tree)}\n`;
  return {
    filename: exportFilename(opts.scope),
    contentType: "text/html; charset=utf-8",
    body,
  };
}
