// Hash links that keep the current scope and add a filter patch, so every
// role/model/session/batch/status shown anywhere can drill into the matching
// task list (or any other section) in one click.
import type { ComponentChildren, JSX } from "preact";
import { buildHash, withScope } from "../router.js";
import type { ScopeParams, Section } from "../router.js";

export function scopeHref(section: Section, scope: ScopeParams, patch: Partial<ScopeParams>): string {
  return buildHash({ section, scope: withScope(scope, patch) });
}

export function ScopeLink(props: {
  section: Section;
  scope: ScopeParams;
  patch: Partial<ScopeParams>;
  title?: string;
  class?: string;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <a class={props.class ?? "cc-link"} href={scopeHref(props.section, props.scope, props.patch)} title={props.title}>
      {props.children}
    </a>
  );
}

/** Link to the Tasks list filtered by `patch`. */
export function TasksLink(props: {
  scope: ScopeParams;
  patch: Partial<ScopeParams>;
  title?: string;
  class?: string;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <ScopeLink section="tasks" scope={props.scope} patch={props.patch} title={props.title} class={props.class}>
      {props.children}
    </ScopeLink>
  );
}
