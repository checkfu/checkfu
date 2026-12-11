# Checkfu

Before pushing, run `bun run check && bun run typecheck && bun run knip`, plus the tests next to
what you changed: `bun x vitest run <file>` in that package, or
`bun run --cwd apps/api test:workerd test/workerd/<File>.workerd.ts` for a workerd test. CI runs the
full suites, so there is no need to run them all here.

Pull requests run `static`, `typecheck`, package tests, and the fast `workerd` reference legs
(`Pi + BundleBudget + Claude Code`, $0 local fake servers). The full `workerd`, journey, browser,
and proof suites run on `main` after merge. To run a specific group before merging, start
`verify-candidate.yml` with the group from `tools/release/Journeys.ts`.

`@checkfu/harnesses` and `@checkfu/integrations` live in their own repositories. Change them there,
then move the pin in `package.json` here.

Do not move or rename `apps/api/test/persisted/Persisted.lock.json`. Released CLIs read that path.

## Architecture Invariants

1. **Direct SQLite Durable Objects with explicit ownership (zero CQRS, zero D1 on the request path):**
   - `TenantDO` (lean Worker, <400 KiB): tenant metadata, agents, environments, API keys, session existence index, usage/budgets, retention-capped audit (`30 d`).
   - `SessionDO` (per session): authoritative live session state, sole event log, versioned step journal (`step_schema_version`), pending inputs, and async outbox to `TenantDO`.
   - `AutomationDO` (per automation): durable cross-run state (schedule arming, polling cursors, admission counters, inbound bindings).
   - `AutomationRunDO` (per run): versioned step journal, durable waits/signals, traces, 30 s recovery alarm.
   - `RepoLineageDO` (lean Worker, <300 KiB, per lineage tree or Memory Store): SHA-256 blobs/trees/commits/refs in R2 (`blobs/<tenantId>/<lineageId>/<sha256>`).
   - Commit files to `RepoLineageDO` **before** journaling the step `commit_id` in `SessionDO`. Multiplex multiple timed tasks per DO through one `alarm_jobs` SQLite table. Keep every DO schema explicitly versioned (`schema_version`) with append-only migrations. Paginate every `SessionDO` read and spill large tool results to R2.
2. **Non-blocking actual-spend with three hard guards and zero arbitrary turn ceilings:**
   - Do not reject parallel calls because earlier calls are unsettled (`requests_started > requests_settled`).
   - Refuse starting new calls/runs/children once settled spend reaches the limit (`≥ 1×`).
   - Refuse new calls when `unpriced_requests > 0` under an active spend limit.
   - Abort runaway in-flight runs/children once settled spend reaches `2×` the limit.
3. **Unprivileged repo-backed workspaces (no FUSE, no root daemon, safe GC & caches):**
   - Container workspace agent runs under its own dedicated UID (separate from harness and agent shell UIDs) with a `0700` control directory so agent commands cannot read presigned URLs or tokens.
   - Forks and child branches live as refs inside the parent's `RepoLineageDO` (zero bytes copied on fork; single-DO reachability GC).
   - Always save a per-session dependency archive; build shared lockfile seeds exclusively during Environment setup (never from model-controlled sessions), transferred via presigned R2 URLs. Bound DO R2 concurrency to ≤6 requests per invocation.
4. **Keep intentional stack choices and isolate public package boundaries:**
   - Keep `@alchemy.run/cloudflare` for infrastructure, Effect 4 on the server, Effect UI on the dashboard, and `@cloudflare/forge` for code generation.
   - Keep Effect out of default public packages: zero-dep `@checkfu/sdk` (`@checkfu/sdk/effect` optional), Python SDK, and decoupled `@checkfu/harnesses` without `@checkfu/sdk` or tarball SHA pins.
5. **Ergonomic API & 3-tool Code Mode MCP:**
   - Expose 3 Code Mode MCP tools (`search`, `execute_read`, `execute_write`), where `execute_write` declares and enforces its `{ method, path }[]` manifest at runtime.
   - Keep PR CI under 6 minutes with real `workerd` coverage (`Pi + BundleBudget + Claude Code`) on $0 local fake servers.
