# Dependency patches

## Domain verification

The frozen dependency install applies this patch to the pinned build of `@alchemy.run/domain`. It enables the existing solver feasibility check at the start of aggregate and model exploration, as used by `Prove`. The solver can discard branches it proves unreachable and retains branches whose feasibility is unknown. The verification assertions, exploration bounds and fault obligations are unchanged.

The patch also models the shared path-segment check as a nonempty string that excludes slash, backslash, and the two dot segments. Other patterns remain explicitly unread in the proof report. The runtime codec is unchanged.

Remove the verification hunks when the pinned build supports both capabilities. Update the dependency patch guard in the setup action at the same time.

## Domain history backfill

The domain patch preserves journal order within each source when rebuilding a view or projection. A backward clock adjustment can make a later event look older. Applying it first advances the consumer checkpoint past an earlier event and drops that event from the rebuilt history.

The merge chooses by timestamp among the next events from each source. A small buffer is merged in memory. A larger buffer uses an index rebuilt in bounded pages when a Worker starts with pending history. The original buffer rows and held flags remain readable during a rollback. Remove the runtime hunks when the pinned build includes equivalent ordered backfill. The automation history regression exercises both the production run view and a view with two sources.

## Cloudflare Worker export comparison

The pinned Cloudflare provider patch omits Durable Object constructor and service context representations when comparing Worker exports for plan equality. Saved state may contain their serialized forms. The comparison retains export names, kinds, and storage declarations. The provider still compares bundle and deployment metadata hashes before it checks the export declarations. Remove the patch and its manifest, lockfile, and setup guard entries when the pinned provider includes the fix.

The patch also scopes cached Rolldown builds by the generated Worker entry. A retirement-filtered upload cannot reuse a bundle that still exports classes absent from the Worker. Planning hashes the effective exports and bindings for absent retiring classes so a successful filtered upload converges. Reconciliation uses Cloudflare settings to decide whether to retain or migrate a live class. [Offline regression](../apps/cli/test/WorkerExportPlan.test.ts)

## Local Worker class retirement

The Alchemy patch passes previous resource attributes to local configuration resolution. The Cloudflare patch uses the last hosted class inventory when it resolves retiring Durable Object bindings. A fresh local Worker leaves absent retiring classes out of its namespace inventory and bundle. An existing Worker keeps its retiring namespaces and saved objects available after a same-stage restart.

The Workerd retirement fixture checks both cases through the local provider and HTTP. Remove both local retirement changes when the pinned versions support the same behavior.

## Durable schedule arming

The domain runtime stores the command identity, cancellation token, directory registration, and callback in one Durable Object transaction. A failed callback write rolls back the arming receipt, so retrying the same scheduling command inserts the callback. Remove these hunks when the pinned domain runtime commits these writes together.
