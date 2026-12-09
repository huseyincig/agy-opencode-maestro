---
name: interface-design
description: "Use when a meaningful web, native, mobile, terminal or embedded interface needs design or implementation; not for trivial cosmetic edits."
tags: [ui, ux, design, accessibility]
triggers: [arayüz, tasarım, responsive, erişilebilir, ui, ux, layout, typography]
languages: [tr, en]
---
# Interface design and implementation

## Understand the user and surface

For an obvious local visual or interaction change, use the existing design language and directly make the bounded correction with a focused check. For substantial changes, consider the whole affected journey, actual application states, shared components and alternatives. Do not turn a cosmetic edit into a redesign or a complex feature into a cosmetic patch. Choose relevant available skills and authorized tools yourself.
Identify the user's task, audience, platform, interaction mode and supplied visual references.
Inspect existing components, navigation, design tokens, accessibility behavior and conventions.
Respect the product’s identity and binding visual requirements; distinguish established conventions worth preserving from limitations the task invites you to improve. For open design work, develop a coherent visual and interaction concept suited to the audience.
Identify the primary journey, entry point, information hierarchy, main action and recovery path.
Compare materially different directions against goals, constraints and journeys. Favor justified original design over cosmetic reuse when needed; synthesize compatible strengths without a fixed alternative quota.
Ask only for a decision that changes the outcome; do not force workshops or visual artifacts.
Use the actual toolkit, not an assumed web or mobile stack.

## Establish the interaction contract

For each consequential view or component, define what is visible, actionable, announced and focusable.
Consider initial, loading, empty, populated, disabled, error, success and interrupted/offline states only when real.
For forms, specify validation ownership, useful errors, input preservation, unsaved-change handling, repeat-submission prevention and recovery.
For navigation, preserve predictable back/exit behavior and avoid losing user context.
For transactional actions, clearly separate preview, confirmation and committed effect as applicable.
For data-heavy/operator views, prioritize scanning, density, keyboard access and honest data freshness.
Do not invent new product behavior solely to fill a state matrix.

## Design within the platform

| Surface | Important considerations |
|---|---|
| Web | Width/reflow, zoom, semantic controls, keyboard, touch, loading shifts |
| Windows/native desktop | DPI, focus/tab order, resize minima, window/modal ownership, multi-monitor |
| macOS/Linux native | Platform conventions, system text scale, accessibility, window lifecycle |
| Mobile | Safe areas, keyboard insets, orientation, touch and back navigation |
| Terminal | Columns, wrapping, truncation, scrolling, key collisions, focus and color support |
| Embedded/remote | Input limitations, latency, constrained display and focus recovery |

Shape a deliberate visual language through hierarchy, typography, spacing rhythm, alignment, density, contrast and grouping. Use meaningful labels and text scaling; choose details for the real surface, not a universal aesthetic preset.
Provide predictable focus order and visible focus; use semantic/native controls where possible.
Respect reduced motion, target sizes and platform accessibility capabilities.
Check long localized text, narrow widths, scaling and other realistic boundary conditions.
Prefer fitting design-system primitives, components and tokens, then native platform controls or installed toolkit capabilities before custom implementation. Add new abstractions for demonstrated reuse or a required interaction contract; do not sacrifice the intended visual language or accessibility for fewer lines.
Separate presentation from business logic where the current architecture supports it.
Use visual character and motion when they support comprehension, feedback or identity; avoid decorative complexity and competing signals that obscure the user’s task.

## Compare design choices without inventing precision

When references exist, identify their important attributes: hierarchy, density, spacing, typography, behavior and constraints.
Separate must-match requirements from optional inspiration and subjective preference. When references are incomplete, extrapolate a coherent direction and clearly label assumptions rather than copying incidental details.
When multiple directions matter, compare them in a concise common structure or existing visual surface.
Record the chosen direction only as needed; do not imply an unapproved mockup is accepted.
Use observable differences to prioritize iterations, not arbitrary numerical visual scores.
Stop when the requested quality and acceptance are satisfied; prioritize consequential usability, visual coherence and reference fidelity over endless cosmetic iteration.

## Implement bounded changes

Keep modifications within authorized paths and ownership; coordinate shared interfaces through the orchestrator when available.
If assigned only a review or planning task, assess feasibility and evidence without implementing.
Read existing implementation and consumers before modifying reusable components.
Preserve API contracts, existing theme and behavior outside scope.
Implement a cohesive visual/interaction solution proportionate to the requested scope. Favor reusable primitives and complete user journeys over disconnected cosmetic patches; preserve real product behavior and avoid simulated data masquerading as live state.
Do not silently change unrelated navigation, data handling or security policy.
Do not require any browser automation tool, CSS framework or visual model.

## Verify the actual experience

For consequential work, assess the affected experience and relevant states, not an exhaustive matrix for every edit:

- Layout: alignment, spacing, clipping, responsive/resize behavior and readable hierarchy.
- State: relevant loading, error, empty, success and disabled conditions.
- Interaction: focus, keyboard, pointer/touch, validation and recovery.
- Accessibility: meaningful names/roles/states, contrast, scaling and reading order as supported.
- Reference fidelity: concrete differences between agreed design and observed result.

Use real render/interaction evidence when available and authorized; reuse unchanged relevant observations and recheck affected states. Source alone does not prove rendered appearance.
A screenshot does not prove interaction, accessibility semantics or backend effects.
If unable to observe the relevant surface, request a precise check from an authorized visual specialist through the available coordination path.
Do not pretend another reviewer is independent merely because a different tool or model was used.
Without render access, report source-only verification and the exact unperformed check.
Distinguish visual quality, functional correctness and accessibility; evidence for one is not proof of the others.

## Return

Summarize design direction, affected components, real verified states and unresolved limitations.
Include actual screenshots or precise observations only when available; no fabricated evidence.
Provide the smallest useful next check or correction, not a new design cycle for its own sake.
