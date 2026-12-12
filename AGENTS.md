# Checkfu

Open-source managed agent and autonomous bot core built on Cloudflare Workers, SQLite Durable Objects, and Pi Durable.

Before pushing, run `bun run check && bun run typecheck && bun run knip`, plus the tests next to what you changed: `bun x vitest run <file>` in that package, or `bun run --cwd apps/api test:workerd test/workerd/<File>.workerd.ts` for a workerd test.

Pull requests run `static`, `typecheck`, package tests, and the fast `workerd` reference leg (`Pi + BundleBudget`, $0 local fake servers). Full `workerd`, journey, and browser suites run on `main` after merge, or on demand via `verify-candidate.yml` with a group from `tools/release/Journeys.ts`.

`@checkfu/integrations` lives in its own repository. Change it there, then move the pin in `package.json` here.

## Package Map

- `packages/pi` (`@checkfu/pi`): Pi Durable session runtime, multi-provider catalog/dispatch, prompt-cache/compaction/run-validation helpers, built-in bot tools (`web_search`, `web_fetch`, `remember`), OpenAPI & MCP execution, and sandbox image (`packages/pi/container/Sandbox.Dockerfile`).
- `packages/domain` (`@checkfu/domain`): Pure domain types, schemas, IDs, cron/quiet-hours evaluation, and tool permission policy helpers.
- `packages/sdk` (`@checkfu/sdk`): `CheckfuApi` HTTP contract, Promise-first SDK (optional `@checkfu/sdk/effect`), local tools (`defineTool`, `runWithLocalTools`), and stream fold helpers.
- `packages/authoring`: Markdown/YAML project parser and `checkfu-lock.json` codec.
- `packages/workspace-agent`: Unprivileged Go workspace agent inside the sandbox container.
- `apps/api`: 4 Workers (`ApiWorker`, `TenantWorker`, `RepoWorker`, `SessionHostWorker`) and direct SQLite Durable Objects (`TenantDO`, `SessionDO`, `RepoLineageDO`, `PiSession`, `SessionWorkspace`, `Connection`, `SessionSandbox`, `CodemodeSandbox`, `WebhookFanout`, `WebhookDeliverer`).
- `apps/cli`: `checkfu` CLI (`deploy`, `run`, `apply`, `doctor`, `runner`, and generated resource commands).
- `apps/mcp`: Streamable HTTP MCP Worker (3-tool Code Mode + compact generated API tools).
- `apps/app`: Effect UI Dashboard Worker.
- `apps/docs`: Mintlify documentation site.
- `tools/forge`: Single-source OpenAPI, TypeScript SDK, CLI, and MCP code generator.

## Architecture Invariants

1. **Direct SQLite Durable Objects with explicit ownership (zero CQRS, zero D1):**
   - `TenantDO` (`TenantWorker`, <400 KiB, enforced by `BundleImportGuard.test.ts`): tenant metadata, agents, environments, API keys, keyed session registry, channels, cross-session interaction inbox, usage/budgets, retention-capped audit (`30 d`).
   - `SessionDO`: authoritative live session state, sole event log, versioned step journal (`step_schema_version`), pending inputs, session-attached schedules/routines, non-blocking interactions, hibernatable WebSockets (`/v1/sessions/:id/ws`), idle memory dream alarms, and crash-safe `tenant_outbox`.
   - `RepoLineageDO` (`RepoWorker`, <300 KiB, per lineage tree or Memory Store): SHA-256 blobs/trees/commits/refs in R2 (`blobs/<tenantId>/<lineageId>/<sha256>`), cross-lineage isolation enforced by `RepoIsolation.test.ts`, and `r2_outbox`.
   - Commit files to `RepoLineageDO` **before** journaling step `commit_id` in `SessionDO`. Multiplex timed tasks per DO through `alarm_jobs` with explicit `"retry" | "best_effort"` policies. Drain outboxes via shared `Sqlite/Outbox.ts` (60s claim window, parallel delivery, 1s–1h backoff, stuck alert at 12 attempts). Keep every DO schema monotonically versioned (`schema_version`).
2. **Single Pi Durable runtime across all model providers:**
   - All agents run on Pi (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`) inside `PiSession` Durable Objects.
   - Built-in providers (`anthropic`, `openai`, `openrouter`, `cloudflare-ai-gateway`, `cloudflare-workers-ai`) plus custom `CHECKFU_PROVIDERS` manifests (`openai-responses`, `openai-completions`, `anthropic-messages`).
   - Keep provider API keys and Vault secrets isolated to `SessionHostWorker` (never bound on public `ApiWorker`).
3. **Non-blocking actual-spend with three hard guards and zero arbitrary turn ceilings:**
   - Allow parallel calls while earlier calls are unsettled (`requests_started > requests_settled`).
   - Refuse new calls/runs/children once settled spend reaches `≥ 1×` limit, or when `unpriced_requests > 0` under an active spend limit.
   - Abort runaway in-flight runs/children once settled spend reaches `2×` limit.
4. **Unprivileged repo-backed workspaces (no FUSE, no root daemon, safe GC & caches):**
   - Container workspace agent runs as UID `1002` (`workspace-agent`), separate from agent shell UID `1001` (`agent`), with a `0700` control directory.
   - Forks and child branches live as refs inside the parent `RepoLineageDO` (zero bytes copied on fork; single-DO reachability GC).
   - Bound DO R2 concurrency to ≤6 requests per invocation.
5. **Mechanical verification over prose:**
   - Codify invariants in Effect schemas and automated tests (`WorkflowPaths.test.ts`, `BundleImportGuard.test.ts`, `RepoIsolation.test.ts`, `SqlWriteBudget.test.ts`, `generate:check`, `knip`) rather than unstructured markdown documents.
   - Keep `@alchemy.run/cloudflare`, Effect 4 on the server, Effect UI on the dashboard, `@cloudflare/forge` for codegen, and Promise-first `@checkfu/sdk` (`@checkfu/sdk/effect` optional).
