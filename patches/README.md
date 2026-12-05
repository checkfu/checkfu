# Dependency patches

## Workflow harness host

Workflows use the Cloudflare harness host to validate tool replies, build OpenAPI requests and bound code execution. This patch exposes the host functions and schemas and carries the workflow response limit through the OpenAPI transport. The pinned release includes query ownership checks and exact tool schemas for paginated connector catalogs. Remove the workflow patch and its setup guard once the pinned release includes these host contracts. [Request builder coverage](../apps/api/test/OpenApi.test.ts) [Workflow tool coverage](../apps/api/test/WorkflowTool.test.ts)

## Domain runtime and verification

The frozen dependency install applies this patch to the pinned build of `@alchemy.run/domain`. It enables the existing solver feasibility check at the start of aggregate and model exploration, as used by `Prove`. The solver can discard branches it proves unreachable and retains branches whose feasibility is unknown. The verification assertions, exploration bounds and fault obligations are unchanged.

The verifier models the shared path-segment check and the anchored lowercase ASCII grammar used by Workflow node names. The runtime codecs still validate every replayed input.

Replay can construct an empty dictionary when the codec accepts it for an indexed schema. Only fully modeled inputs can establish facts about opaque calls in the solver. A sampled input can be used to compare the symbolic prediction with the real handler after its opaque conditions have been checked.

The policy explorer can read a committed aggregate snapshot by key. A read of an absent key yields its initial state without creating an instance. Delivery-order exploration includes aggregate references in source helpers. The explorer rejects a read when it cannot account for the reference in its ordering analysis.

Policies and directly sourced views receive the aggregate event's actual stream and sequence. Each stream keeps its own sequence when a decision appends to several instances.

The explorer follows policy reads of a directly keyed, single-source view when the requested stream and version match its applied checkpoint. View dependencies are discovered from the policy source and the explorer preserves the distinction between a committed missing value and a missing checkpoint.

After a policy reads an exact, committed view checkpoint, the explorer can follow unfiltered pages of that same view journal during the delivery. Entries keep the original command identity and use the view’s own stream and sequence. The view’s cursor can differ from the source sequence when a source event has no journal entry.

The policy explorer follows durable signals with names built from typed input. It keeps the first result for each name and resumes only the wait for that name. The Workflow fixture covers delivery before and after the wait starts and verifies that a later Session turn cannot consume the original turn’s wait.

The patch also keeps each solver answer for the life of the solver, keyed by a SHA-256 of the query text. Identical text is an identical formula, so an unsat answer holds and a stored model still satisfies it. A stored model is parsed again for each query. An unknown answer is not kept, since a timeout can end differently. In the unified Checkfu proof, 62% of about 103,000 queries repeat an earlier query, and they took 55% of the run.

The Cloudflare backfill waits for the new Worker deployment before starting a changed backfill. An upload with the same backfill inputs leaves the completed backfill in place. [Offline deployment regression](../apps/cli/test/DomainBackfillPlan.test.ts)

Durable schedules commit their arming identity, cancellation token, directory registration job, and callback together. A failed callback write preserves the previous schedule and allows a retry. [Native Workerd regression](../apps/api/test/workerd/ScheduleArming.workerd.ts)

Remove the patch and its manifest and lockfile entries when the pinned build includes these changes. Update the dependency patch guard in the setup action at the same time.

## Domain history backfill

The domain patch preserves journal order within each source when rebuilding a view or projection. A backward clock adjustment can make a later event look older. Applying it first advances the consumer checkpoint past an earlier event and drops that event from the rebuilt history.

The merge chooses by timestamp among the next events from each source. A small buffer is merged in memory. A larger buffer uses an index rebuilt in bounded pages when a Worker starts with pending history. The original buffer rows and held flags remain readable during a rollback. Remove the runtime hunks when the pinned build includes equivalent ordered backfill. The automation history regression exercises both the production run view and a view with two sources.

## Cloudflare Worker export comparison

The pinned Cloudflare provider patch omits Durable Object constructor and service context representations when comparing Worker exports for plan equality. Saved state may contain their serialized forms. The comparison retains export names, kinds, and storage declarations. The provider still compares bundle and deployment metadata hashes before it checks the export declarations. Remove the patch and its manifest, lockfile, and setup guard entries when the pinned provider includes the fix.

The patch also scopes cached Rolldown builds by the generated Worker entry. A retirement-filtered upload cannot reuse a bundle that still exports classes absent from the Worker. Planning hashes the effective exports and bindings for absent retiring classes so a successful filtered upload converges. Reconciliation uses Cloudflare settings to decide whether to retain or migrate a live class. [Offline regression](../apps/cli/test/WorkerExportPlan.test.ts)

## Local Worker class retirement

The Alchemy patch passes previous resource attributes to local configuration resolution. The Cloudflare patch uses the last hosted class inventory when it resolves retiring Durable Object bindings. A fresh local Worker leaves absent retiring classes out of its namespace inventory and bundle. An existing Worker keeps its retiring namespaces and saved objects available after a same-stage restart.

The Workerd retirement fixture checks both cases through the local provider and HTTP. Remove both local retirement changes when the pinned versions support the same behavior.

## Workflow tool access through the standalone harness

The pinned harness patch exposes the existing OpenAPI request builder, tool response schemas, and script boundary wrapper on its host interfaces. The OpenAPI response reader accepts a smaller body limit for Workflow actions and reports overflow before persisting or retransmitting the response. Existing Session tools retain the package's default limit. Remove the patch and its dependency guard once the pinned build includes both the query and workflow host changes.
