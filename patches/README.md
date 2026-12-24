# Dependency patches

A patch is a last resort: use the library as published first. When a pinned version moves, delete the patch, run the tests named here, and write it again only for the ones that still fail. `.github/actions/setup/action.yml` checks the file name and its SHA-256, so change both together.

## `@alchemy.run/cloudflare`

It changes what happens to a Durable Object class that a Worker is retiring, for deploys and for the local stack. Not sent upstream, as far as this repository records.

| What it adds | Fails without it |
| --- | --- |
| The local stack leaves out a retiring class it never stored objects for, and still binds one it did, so those objects can move out. | `apps/api/test/workerd/WorkerRetirement.workerd.ts` |
| A deploy compares and hashes a Worker without the retiring classes that Cloudflare no longer hosts for it, so a finished retirement does not upload the Worker again on every deploy. | `apps/cli/test/WorkerExportPlan.test.ts`, "compares a retired Worker against its effective bundle…" |
| A deploy ignores the runtime wiring of a Durable Object export (its constructor and services) when it compares saved state with the code. | `apps/cli/test/WorkerExportPlan.test.ts`, "compares persisted Worker export descriptors…" |
| A build is cached by its entry, because retirement can change that entry between two builds in one run. | `apps/cli/test/WorkerExportPlan.test.ts`, "uses the requested effect entry…" |

The patch edits both `lib/` (what runs) and `src/` (what types and source maps read), so keep the two the same.
