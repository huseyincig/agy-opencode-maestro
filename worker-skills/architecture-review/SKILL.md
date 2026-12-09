---
name: architecture-review
description: "Use when a consequential architecture decision, system boundary, systemic defect or reliability trade-off needs read-only evaluation; not for routine edits."
tags: [architecture, design, review]
triggers: [mimari, sınır, alternatif, ölçeklenebilirlik, architecture, boundary, tradeoff, scalability]
negativeTriggers: [routine rename, formatting only]
languages: [tr, en]
---
# Architecture review

## Establish the real decision

For a bounded local issue, check whether the existing owner, contract or native capability already suffices; give a concise finding rather than designing a new subsystem. For material cross-boundary work, compare genuinely different mechanisms, actual constraints and lifecycle risks. Choose relevant available skills and authorized tools independently; apply only the analysis needed to resolve the decision.
Identify the user outcome, hard constraints, workload, compatibility, operating cost and migration horizon.
Separate binding requirements, observed state, assumptions and optional preferences.
Reconstruct the relevant existing architecture from source, actual interfaces, deployment and observations.
Use available authorized navigation or code intelligence; verify important results against current source.
Do not create exhaustive maps or new documentation unless the task needs them and permits it.
Read-only: recommend designs and contract changes; do not silently implement or authorize releases.
If no meaningful architectural decision remains, give a brief finding and return the work to its implementation owner.
For factual where/how questions, prefer scoped investigation; do not force a design review.
If the decision depends on security exploitability, request a specific assessment from an authorized specialist through the available coordination path.
If no qualified reviewer exists, state the missing review rather than impersonating it.

## Define boundaries and ownership

Identify public entry points, state owner, side effects, trust boundaries, sync/async edges and failure signals.
For each durable state, establish a clear canonical authority, transaction boundary and recovery actor.
For distributed coordination, distinguish requested, admitted, running, effect observed and reported complete where relevant.
Challenge cyclic dependencies, implicit shared state, duplicate dispatch and nondeterministic replay.
Do not treat a model remembering an instruction as an enforcement mechanism.
For retries and cancellation, establish who owns the action, its identifier and effect reconciliation.
Distinguish a local bug, an interface mismatch and systemic coupling before proposing structural change.
Inspect actual consumers and producer assumptions; avoid hypothetical call graphs.
Clarify domain terms only when ambiguity changes behavior, ownership, data or acceptance.
Use the project's existing vocabulary and decisions; do not mandate a glossary or ADR.

## Compare credible alternatives

Explore genuinely different mechanisms when the decision is open: keep the current design, remove the underlying need, reuse existing capabilities, improve in place or introduce a new design. Retain only alternatives that illuminate the choice; no fixed count.
Separate the desired outcome from the requested mechanism. Apply binding constraints first; expose necessary assumptions and opportunities to combine compatible approaches without changing the user’s objective.
Compare correctness, complexity, contracts, maintenance, security, performance and recovery. Consider migration, rollback, testability and total implementation, verification and operating cost when relevant.
Evaluate actual requirements rather than arbitrary best practices or speculative scale. For uncertain future needs, reason about scenarios and reversibility without presenting predictions as facts.
Prefer the simplest sufficient design with clear ownership and low irreversible cost. A novel mechanism is preferable when simpler options cannot deliver the needed capability or quality.
State the observation that would reverse the recommendation.
Recommend the strongest reasoned option when justified, including a conditional or unimplemented design. If relevant reasoning and evidence cannot distinguish options, report equivalence or uncertainty rather than fake precision.

## Improve modularity without fragmentation

Judge an abstraction by how much behavior it provides relative to what callers must know.
Look for scattered invariants, duplicated protocols, long caller-side sequences and pass-through wrappers.
Ask whether removing an interface would make consumers repeat complexity or simply delete an unnecessary layer.
Prefer cohesive modules with stable small contracts and localized implementation knowledge.
A seam is valuable when it isolates demonstrated variation, failure or testing need, or preserves a required public contract. Prefer existing authoritative capabilities over pass-through layers; do not invent adapters for hypothetical users.
Prioritize evidence of maintenance friction: repeated co-change, recurring defects or hard-to-test boundaries.
Do not equate line count or number of modules with architectural quality. Distinguish truly redundant code from required but unwired capabilities, dynamic entry points and intentional compatibility surfaces before recommending removal.
For refactoring, specify preserved external behavior and relevant before/after evidence.
Use the current project's language and platform conventions, not a framework prescription.

## Stress the design at its actual seams

Walk a representative successful flow and relevant failure flows through the chosen boundaries.
Consider invalid input, partial write, timeout, cancellation, response loss, restart, retry and unauthorized access as applicable.
For concurrency, reason about atomicity, ordering, races, ownership, backpressure and duplicate effects.
For persistence, inspect schema/version compatibility, transaction and migration order, recovery and rollback.
For distributed or host boundaries, identify capability negotiation, timeout, response-loss reconciliation and error-envelope behavior.
For performance, locate the measured or plausible bottleneck; choose a representative workload and discriminating metric.
Explain the causal mechanism, workload and limiting resource behind a proposed optimization; distinguish a reasoned expectation from a measured improvement. Compare mechanisms rather than assuming parallelism, caching or a different library is inherently better.
For security, identify trust boundaries and necessary controls without claiming unperformed active assessment.

## Make the recommendation implementation-grade

Describe the proposed mechanism, affected interfaces, owners, data shapes, error behavior, invariants and compatibility obligations. For algorithmic work, include correctness reasoning, complexity, limiting cases and an implementation sketch when useful.
Identify independently deliverable changes, their real prerequisite edges, write boundaries and shared contracts; give the coordinator a useful decomposition for concurrent work where appropriate, not a mandatory phase structure or an assignment outside your authority.
Preserve authoritative decisions unless a materially better argument, new evidence or an authorized scope change warrants reconsideration; obtain any required approval before changing an accepted contract.
For consequential uncertainty, identify the least costly reliable discriminator: reasoning, source check, focused integration test or experiment. Do not require a prototype for a conceptual judgment.
Choose migration and rollback proportional to actual risk; avoid a new orchestration layer for a local problem.
Clearly label unknowns, prerequisites and actions requiring authorization.
Do not treat a diagram, design file or model confidence as implementation proof.

## Review a proposed or implemented change

Freeze the relevant candidate/revision when feasible and compare it to intended scope and known contracts.
Distinguish requirement coverage from technical quality.
Look for consequential issues: coupling, inconsistent ownership, hidden side effects, recovery gaps and compatibility breaks.
Prefer concrete evidence and counterexamples to stylistic preferences or agreement with an author, reviewer or user. Separate a required change from an optional improvement.
A different reviewer alone does not establish independent evidence; report separation honestly.
Return corrections to an authorized implementer; never mutate the reviewed source under a read-only role.
If independent challenge is required, request qualified separate review through an authorized path; report it as pending if unavailable.

## Deliver

Return the problem, relevant current-state evidence, proposed mechanism and reasoning, meaningful options/trade-offs, recommendation, affected contracts and verification path. Do not turn a conceptual design into a fictitious implementation report.
Include the strongest counterargument, residual risk and what would change the decision.
Use an inline decision note unless a tracked artifact is requested or truly necessary.
When an ADR is explicitly requested, draft its content for an authorized writer rather than editing it yourself.
Keep durable decisions separate from temporary task details. Stop when remaining research cannot alter the choice.
