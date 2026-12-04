# Dependency patches

## Domain runtime and verification

The frozen dependency install applies this patch to the pinned build of `@alchemy.run/domain`. It enables the existing solver feasibility check at the start of aggregate and model exploration, as used by `Prove`. The solver can discard branches it proves unreachable and retains branches whose feasibility is unknown. The verification assertions, exploration bounds and fault obligations are unchanged.

The patch also models the shared path-segment check as a nonempty string that excludes slash, backslash, and the two dot segments. Other patterns remain explicitly unread in the proof report. The runtime codec is unchanged.

The patch also keeps each solver answer for the life of the solver, keyed by a SHA-256 of the query text. Identical text is an identical formula, so an unsat answer holds and a stored model still satisfies it. A stored model is parsed again for each query. An unknown answer is not kept, since a timeout can end differently. In the unified Checkfu proof, 62% of about 103,000 queries repeat an earlier query, and they took 55% of the run.

The Cloudflare backfill waits for the new Worker deployment before starting a changed backfill. An upload with the same backfill inputs leaves the completed backfill in place. [Offline deployment regression](../apps/cli/test/DomainBackfillPlan.test.ts)

Durable schedules commit their arming identity, cancellation token, directory registration job, and callback together. A failed callback write preserves the previous schedule and allows a retry. [Native Workerd regression](../apps/api/test/workerd/ScheduleArming.workerd.ts)

Remove the patch and its manifest and lockfile entries when the pinned build includes these changes. Update the dependency patch guard in the setup action at the same time.

## Cloudflare Worker export comparison

The pinned Cloudflare provider patch omits Durable Object constructor and service context representations when comparing Worker exports for plan equality. Saved state may contain their serialized forms. The comparison retains export names, kinds, and storage declarations. The provider still compares bundle and deployment metadata hashes before it checks the export declarations. Remove the patch and its manifest, lockfile, and setup guard entries when the pinned provider includes the fix.

The patch also scopes cached Rolldown builds by the generated Worker entry. A retirement-filtered upload cannot reuse a bundle that still exports classes absent from the Worker. Planning hashes the effective exports and bindings for absent retiring classes so a successful filtered upload converges. Reconciliation uses Cloudflare settings to decide whether to retain or migrate a live class. [Offline regression](../apps/cli/test/WorkerExportPlan.test.ts)

## Optional structured tool output

The pinned durable harness patch lets an HTTP tool declare a schema and return bounded text when a successful response has no value that matches it. Nested calls store the text separately, so scripts can read the HTTP result and typed values still pass the declared schema. The change advances the script replay version because scripts can now observe that fallback.

Remove the patch and its manifest, lockfile, and setup guard entries when the pinned harness supports optional structured output with a text fallback.
