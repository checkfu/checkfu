# Checkfu

Open-source managed agent and autonomous bot core built on Cloudflare Workers, SQLite Durable Objects, and Pi Durable.

Before pushing, run `bun run check && bun run typecheck && bun run knip`, plus the tests next to
what you changed: `bun x vitest run <file>` in that package, or
`bun run --cwd apps/api test:workerd test/workerd/<File>.workerd.ts` for a workerd test. CI runs the
full suites, so there is no need to run them all here.

Pull requests run `static`, `typecheck`, package tests, and the fast `workerd` reference leg
(`Pi + BundleBudget`, $0 local fake servers). The full `workerd`, journey, and browser suites run
in the merge queue, on the commit that becomes `main`: a pull request merges only when they pass.
To run a specific group before queueing, start `verify-candidate.yml` with the group from
`tools/release/Journeys.ts`.

`@checkfu/integrations` lives in its own repository. Change it there, then move the pin in
`package.json` here. The Pi runtime, provider catalog, and workspace tool contracts live directly
in this repository under `packages/pi` (`@checkfu/pi`).

## Package Map

- `packages/pi` (`@checkfu/pi`): Pi Durable session runtime, multi-provider catalog/dispatch, OpenAPI & MCP tool execution, and lightweight Linux sandbox image (`packages/pi/container/Sandbox.Dockerfile`).
- `packages/domain` (`@checkfu/domain`): Pure domain types, schemas, IDs, constants, and validation helpers.
- `packages/sdk` (`@checkfu/sdk`): `CheckfuApi` HTTP contract + Promise and optional Effect (`@checkfu/sdk/effect`) SDKs, local tools (`defineTool`, `runWithLocalTools`), and stream fold helpers.
- `packages/authoring`: Markdown/YAML project parser and `checkfu-lock.json` codec.
- `packages/pi/container/workspace-agent`: Unprivileged Go workspace agent built into the sandbox image.
- `apps/api`: Workers (`ApiWorker`, `TenantWorker`, `RepoWorker`, `SessionHostWorker`) and direct SQLite Durable Objects (`TenantDO`, `SessionDO`, `AutomationDO`, `AutomationRunDO`, `RepoLineageDO`, `PiSession`, `SessionWorkspace`, `Connection`, `SessionSandbox`, `CodemodeSandbox`, `WebhookFanout`, `WebhookDeliverer`).
- `apps/cli`: `checkfu` CLI (`deploy`, `run`, `apply`, `doctor`, `runner`, and generated resource commands).
- `apps/mcp`: Streamable HTTP MCP Worker (3-tool Code Mode + generated API tools).
- `apps/app`: Effect UI Dashboard Worker.
- `apps/docs`: Mintlify documentation site.
- `tools/forge`: Single-source OpenAPI, SDK, CLI, and MCP code generator.

## Architecture Invariants

1. **Direct SQLite Durable Objects with explicit ownership (zero CQRS, zero D1):**
   - `TenantDO` (lean Worker, <400 KiB): tenant metadata, agents, environments, API keys, session existence index, usage/budgets, retention-capped audit (`30 d`).
   - `SessionDO` (per session): authoritative live session state, sole event log, versioned step journal (`step_schema_version`), pending inputs, and async outbox to `TenantDO`.
   - `AutomationDO` (per automation): durable cross-run state (schedule arming, polling cursors, admission counters, inbound bindings).
   - `AutomationRunDO` (per run): versioned step journal, durable waits/signals, traces, 30 s recovery alarm.
   - `RepoLineageDO` (lean Worker, <300 KiB, per lineage tree or Memory Store): SHA-256 blobs/trees/commits/refs in R2 (`blobs/<tenantId>/<lineageId>/<sha256>`).
   - Commit files to `RepoLineageDO` **before** journaling the step `commit_id` in `SessionDO`. Multiplex multiple timed tasks per DO through one `alarm_jobs` SQLite table. Keep every DO schema explicitly versioned (`schema_version`) with append-only migrations. Paginate every `SessionDO` read and spill large tool results to R2.
2. **Single Pi Durable runtime across all model providers:**
   - All agents run on Pi (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`) inside `PiSession` Durable Objects.
   - Support any model provider through built-in providers (`anthropic`, `openai`, `openrouter`, `cloudflare-ai-gateway`, `cloudflare-workers-ai`) and custom `CHECKFU_PROVIDERS` manifests (`openai-responses`, `openai-completions`, `anthropic-messages`).
3. **Non-blocking actual-spend with three hard guards and zero arbitrary turn ceilings:**
   - Do not reject parallel calls because earlier calls are unsettled (`requests_started > requests_settled`).
   - Refuse starting new calls/runs/children once settled spend reaches the limit (`≥ 1×`).
   - Refuse new calls when `unpriced_requests > 0` under an active spend limit.
   - Abort runaway in-flight runs/children once settled spend reaches `2×` the limit.
4. **Unprivileged repo-backed workspaces (no FUSE, no root daemon, safe GC & caches):**
   - Container workspace agent runs under its own dedicated UID (`workspace-agent`, UID 1002), separate from the agent shell UID (`agent`, UID 1001), with a `0700` control directory. The container holds no storage credentials or signed URLs: it reaches repo blobs and dependency archives only through the host's storage proxy on sandbox egress, which scopes every request to its own session.
   - Forks and child branches live as refs inside the parent's `RepoLineageDO` (zero bytes copied on fork; single-DO reachability GC).
   - Always save a per-session dependency archive; build shared environment layers and lockfile seeds exclusively during Environment setup (never from model-controlled sessions). Sessions read seeds through the storage proxy and can never write them. Bound DO R2 concurrency to ≤6 requests per invocation.
5. **Keep intentional stack choices and isolate public package boundaries:**
   - Keep `@alchemy.run/cloudflare` for infrastructure, Effect 4 on the server, Effect UI on the dashboard, and `@cloudflare/forge` for code generation.
   - Keep Effect optional for public SDK users: Promise-first `@checkfu/sdk` (`@checkfu/sdk/effect` optional).
6. **Ergonomic API & 3-tool Code Mode MCP:**
   - Expose 3 Code Mode MCP tools (`search`, `execute_read`, `execute_write`), where `execute_write` declares and enforces its `{ method, path }[]` manifest at runtime.
   - Keep PR CI under 6 minutes with real `workerd` coverage (`Pi + BundleBudget`) on $0 local fake servers.
