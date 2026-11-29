<p align="left">
  <img src="apps/app/public/favicon.svg" width="44" height="44" alt="Checkfu" />
</p>

# Checkfu

**Open-source managed agents for any model. Runs in your own Cloudflare account.**

[![CI](https://github.com/checkfu/checkfu/actions/workflows/ci.yml/badge.svg)](https://github.com/checkfu/checkfu/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.checkfu.com-black.svg)](https://docs.checkfu.com)

Built on Cloudflare Workers, Durable Objects, [Pi Durable](https://github.com/earendil-works), [Alchemy](https://alchemy.run), and [Effect](https://effect.website).

## Quickstart

Requires Node.js 22.0.0 or later, Bun 1.4.2 to build the CLI, a Cloudflare account (Workers Paid, R2 enabled), and model provider credentials or a [custom harness registration](apps/docs/guides/bring-a-custom-harness.mdx). Build from a clean checkout of a revision available in the upstream repository.

```sh
git clone https://github.com/checkfu/checkfu
cd checkfu
bun install --frozen-lockfile
packages=$(mktemp -d)
bun tools/release/Build.ts --prepare "$packages"
npm install -g "$packages"/checkfu-[0-9]*.tgz
checkfu deploy
```

`deploy` signs in to Cloudflare, prompts for a provider key, deploys the server revision built with your CLI, prints your API, MCP, and Dashboard URLs, and saves credentials in `~/.config/checkfu`. To update, check out the target upstream revision, repeat the build and install, then run `checkfu deploy` again.

## Interfaces

Every interface talks to the same API.

- **CLI ([`apps/cli`](apps/cli/README.md)):** Interactive sessions, resource commands, `--format`, and GJSON `--transform`.

  ```sh
  checkfu agents create --name Assistant --model your-model-id
  checkfu environments create --name default
  checkfu sessions create --agent <agent-id> --environment-id <environment-id>
  checkfu sessions connect <session-id>
  ```

- The [SDK](packages/sdk/README.md) provides Promise and Effect clients. Run `npm install @checkfu/sdk` and set `CHECKFU_API_KEY` in your environment.

  ```ts
  import Checkfu from "@checkfu/sdk"

  const client = new Checkfu({
    baseUrl: "https://your-api.workers.dev",
    apiKey: process.env.CHECKFU_API_KEY,
  })
  const session = await client.waitForPending(
    await client.sessions.create({ agent: "<agent-id>", environment_id: "<environment-id>" }),
  )
  await client.sessions.events.send(session.id, {
    events: [{ type: "user.message", content: [{ type: "text", text: "Write a short status report." }] }],
  })
  for await (const event of await client.sessions.events.stream(session.id)) {
    if (event.type === "agent.message") console.log(event.content.map((b) => b.text).join(""))
    if (event.type === "session.status_terminated") break
    if (event.type === "session.status_idle") {
      if (event.stop_reason.type === "requires_action") {
        console.log("Waiting for tool answers", event.stop_reason.event_ids, "at sequence", event.seq)
      }
      break
    }
  }
  ```

  A `requires_action` stop pauses the turn. Send the matching tool answers and reopen the stream with `{ after: event.seq }` from the pause. Other idle reasons end the turn, and a terminal failure can end the session. An archived session's stream closes once its final events have been read.

- **HTTP API (`/v1/*`):** REST + SSE with `Authorization: Bearer $CHECKFU_API_KEY`, plus `GET /openapi.json` for client generation.

  ```sh
  curl -N "https://your-api.workers.dev/v1/sessions/<session-id>/events/stream" \
    -H "Authorization: Bearer $CHECKFU_API_KEY"
  ```

- **MCP** exposes Checkfu operations as tools. Connect an HTTP MCP client to `https://your-mcp.workers.dev/mcp` with `Authorization: Bearer $CHECKFU_API_KEY`. With `@modelcontextprotocol/client`, set `{ versionNegotiation: { mode: "auto" } }`.

- Open the **Dashboard** URL printed by `deploy` and sign in with `CHECKFU_API_KEY` to edit resources, manage artifact publications and grants, and watch live session transcripts.

- Use **YAML and Markdown** with `checkfu apply` to reconcile agent, environment, and automation files through `checkfu-lock.json`. The dashboard can edit these resources and export agents as code.

  ```md
  ---
  # agents/support.md
  name: Support
  model: your-model-id
  ---

  Answer support questions and cite the source you used.
  ```

  ```yaml
  # environments/cloud.yaml
  name: Cloud
  ```

  ```yaml
  # yaml-language-server: $schema=https://your-api.workers.dev/schemas/apply/automation.json
  # automations/report.yaml
  name: Weekday report
  agent: ../agents/support.md
  environment_id: ../environments/cloud.yaml
  initial_events:
    - type: user.message
      content: [{ type: text, text: Write the daily support report. }]
  schedule: { type: cron, expression: "0 9 * * 1-5", timezone: America/New_York }
  ```

  ```sh
  checkfu apply . --dry-run
  checkfu apply . --yes
  ```

## Resources

| Resource | Endpoint | Purpose |
| :--- | :--- | :--- |
| **Agent** | `/v1/agents` | Harness, model, instructions, and tools. Configuration is versioned on edit. |
| **Environment** | `/v1/environments` | Sandbox networking policy (`unrestricted`, or `limited` host/MCP/package allowlists). |
| **Session** | `/v1/sessions` | Conversation, `/workspace` filesystem, and shell bound to an agent, environment, and mounts. |
| **Memory store** | `/v1/memory_stores` | Cross-session UTF-8 files with SHA-256 preconditions, mounted at `/mnt/memory/<name>`. |
| **File** | `/v1/files` | Immutable uploaded or generated bytes. Attach them to a session or use them to build an Artifact version. |
| **Artifact** | `/v1/artifacts` | Versioned file sets with their own document collections. Mount a version in a session, share it by signed link, or publish it as a sandboxed site. |
| **Vault** | `/v1/vaults` | Holds MCP bearer secrets by credential ID in the vault’s `Connection` Durable Object. Archiving or deleting a credential blocks new MCP requests from using its secret and starts erasure. Archiving or deleting a vault does this for all its credentials. Erasure can finish in the background. |
| **Automation** | `/v1/automations` | Cron (with IANA timezone) or manual session triggers with pinned agent versions and run history. |
| **Webhook** | `/v1/webhooks` | HMAC-signed event subscriptions with Durable Object fan-out, retries, and delivery history. |

Retrieve saved session outputs from `GET /v1/sessions/{session_id}/outputs` and use each returned File ID to download its bytes from `GET /v1/files/{file_id}/content`.

Inspect webhook deliveries with `checkfu webhooks:deliveries list --webhook-id "$WEBHOOK_ID"`.

## Agent harnesses

Choose a harness when creating or updating an agent in the dashboard, CLI, API, or project YAML. A session continues to use the harness and model from its pinned agent version.

| Harness | Model example | Credential | Where it runs |
| :--- | :--- | :--- | :--- |
| `pi` (default) | `gpt-5.4` | Model provider key | Durable Object |
| `opencode` | `anthropic/claude-sonnet-5-5` | `ANTHROPIC_API_KEY` | Durable Object |
| `custom` | Chosen by your harness | Custom harness bearer token | Operator-configured HTTPS service |
| `deepseek` | `deepseek-flash` | `DEEPSEEK_API_KEY` | Durable Object |

```sh
checkfu agents create --name Reviewer --harness opencode --model anthropic/claude-sonnet-5-5
```

Built-in harnesses run in Durable Objects. Custom harnesses use an operator-configured HTTPS service. All harnesses call the workspace through Checkfu’s tools. Shell commands and repository checkouts start a Linux workspace. Sessions can mount Files, Artifacts, Skills, and Memory Stores and save files under `/mnt/session/outputs`. All harnesses also support configured MCP servers, OpenAPI tools, approvals, and custom tools. See the [custom harness guide](apps/docs/guides/bring-a-custom-harness.mdx) for setup and an example Worker.

Run the harness acceptance suite with local workerd and scripted model endpoints.

```sh
bun run test:workerd test/workerd/Harnesses.workerd.ts
```

On Apple silicon, set `ALCHEMY_LOCAL_CONTAINER_PLATFORM=host` to run the Linux containers natively on arm64.

## Architecture

- **Pi (`@earendil-works/pi-ai`, `pi-durable`, `pi-codemode`, [`@checkfu/pi-providers`](packages/pi-providers/README.md)):** Runs durable sessions in `PiSession` Durable Objects across Anthropic, OpenAI, OpenRouter, Cloudflare AI Gateway, Workers AI, and custom `CHECKFU_PROVIDERS`.
- **Alchemy (`alchemy`, `@alchemy.run/cloudflare`, `@alchemy.run/domain`):** Declares all Cloudflare resources in `alchemy.run.ts` (no `wrangler.toml`) and runs event-sourced aggregates, decisions, sagas, and views proved with **Z3**.
- **Effect & Forge (`effect`, `@cloudflare/forge`):** Defines routes, events, and errors once in `CheckfuApi` and generates `openapi.json`, `@checkfu/sdk`, the CLI, and the MCP server.
- **Cloudflare (`@cloudflare/computer`, Durable Objects, D1, R2):** Isolates per-session filesystems, Linux shells, credentials, and webhook delivery in Durable Objects, with D1 for lists and R2 for Files and Artifact versions.

```text
  Clients (SDK / CLI / curl)      MCP Clients       Browser (Admin)       Browser (Viewers)
              │                        │                   │                      │
              ▼                        ▼                   ▼                      ▼
     ┌─────────────────┐      ┌─────────────────┐ ┌─────────────────┐    ┌─────────────────┐
     │    ApiWorker    │◄─────│    McpWorker    │ │       App       │    │  ContentWorker  │
     │ /v1/* + Domain  │      │   /mcp server   │ │    Dashboard    │    │  Signed links   │
     │ + Webhook DOs   │◄─────┴────────┬────────┘ │ (holds API key) │    │ & public sites  │
     └────────┬────────┘               │          └────────┬────────┘    └────┬───────┬────┘
              │  ▲                     └───────────────────┴──────────────────┘       │
      ┌───────┼──┴───────────────────────────┐                                        │
      ▼       ▼                              ▼                                        ▼
  ┌───────┐ ┌────┐              ┌─────────────────────────┐                      ┌────────┐
  │  D1   │ │ R2 │              │     PiHarnessWorker     │                      │   R2   │
  │ Lists │ │    │              │   (no public address)   │                      │ (read) │
  └───────┘ └────┘              │  • PiSession DO         │                      └────────┘
                                │  • SessionWorkspace DO  │
                                │  • SessionSandbox DO    │
                                │  • Connection DO/vault  │
                                └────────────┬────────────┘
                                             │
                                             ▼
                                ┌─────────────────────────┐
                                │  CodemodeSandboxWorker  │
                                │   (no public address)   │
                                │  • QuickJS Sandbox DO   │
                                └─────────────────────────┘
```

```text
  Session (PiSession DO)
   ├── Filesystem (SessionWorkspace DO)
   │    ├── /workspace/<repo>        ◄── Cloned GitHub repos + scoped git fetch/pull/push
   │    ├── /mnt/memory/<store>      ◄── Live read/write or read-only MemoryStore passthrough
   │    ├── /mnt/artifacts/<name>    ◄── Version-pinned read-only R2 Artifact passthrough
   │    ├── /mnt/session/uploads/<name> ◄── Read-only File attachment
   │    ├── /mnt/skills/<name>       ◄── Validated SKILL.md + resources (read-only)
   │    └── /mnt/session/outputs     ──► Can be saved as Files after a qualifying final reply
   │
   └── Tool Execution
        ├── File, git & bash tools   ──► SessionWorkspace DO + on-demand Linux machine
        ├── save_artifact           ──► Save a workspace directory as an Artifact version
        ├── artifact_data           ──► Read and write collections on an Artifact saved in this session
        ├── codemode (JS scripts)    ──► CodemodeSandboxWorker (QuickJS, no network/timers, journaled)
        ├── MCP tools                ──► Connection DO (attaches vault bearer token; enforces approvals)
        └── Custom tools             ──► Pauses session (requires_action, $0 compute) until app posts result
```

## Development

Copy [`.env.example`](.env.example) to `.env`, set `CHECKFU_API_KEY` and a model provider key, then start the local runtime (`:1337` API, `:1338` MCP, `http://app-1340.localhost:1340` dashboard):

```sh
[ -f .env ] || cp .env.example .env
bun install
bun run dev
```

- `bun run generate`: Regenerate `openapi.json`, CLI, SDK, and MCP from `CheckfuApi`
- `bun run check` / `bun run typecheck`: Lint, format, directive, and full TypeScript checks
- `bun run test`: Unit tests (`CHECKFU_PROVE=1` includes the Z3 domain proofs run in CI)
- `bun run test:bun` / `bun run test:workerd`: Bun and `workerd` integration tests
- `bun run persisted:check`: Verify stored-data compatibility against committed baselines
- `bun run release:build --qualify <directory>`: Build and qualify `checkfu` and `@checkfu/sdk` release tarballs
- `bun run release:build --verify <directory>`: Verify the digests of qualified release tarballs

Prepare release tarballs in an empty ignored directory, such as `bun run release:build --prepare dist/release-candidate`, or use an empty directory outside the checkout. If an interrupted run leaves files in that directory, use a fresh empty directory for the retry.

For a release, run the installed-client journeys against the same tarballs that passed package qualification. Use an absolute package directory and keep the integrity printed by `--prepare`.

```sh
bun run release:build --prepare "$packages"
bun run release:build --qualify-prepared "$packages" "$integrity"
CHECKFU_RELEASE_CANDIDATES="$packages/candidates.json" \
  CHECKFU_RELEASE_CANDIDATES_INTEGRITY="$integrity" \
  CHECKFU_VERIFICATION_DIR="$evidence" bun run verify all
bun run verify release "$packages" "$integrity" \
  "$evidence"/{clients,ui,browser,mcp,api,project,machines,harnesses,coding-sdk-mcp,coding-cli-yaml,domain}.json
```

The release command verifies the qualified record and both tarballs before importing results. The matrix requires the independently run journeys to use that record and the same clean source commit.

### Layout

- [`apps/api`](apps/api): HTTP/SSE API, domain host, Pi harness, workspaces, connections, webhooks, content Worker
- [`apps/app`](apps/app): TanStack Router/Query web dashboard Worker
- [`apps/cli`](apps/cli): `checkfu` CLI
- [`apps/docs`](apps/docs): Mintlify source for [docs.checkfu.com](https://docs.checkfu.com)
- [`apps/mcp`](apps/mcp): Generated HTTP MCP Worker
- [`packages/authoring`](packages/authoring): Markdown/YAML project parser, validator, and `checkfu-lock.json` codec
- [`packages/domain`](packages/domain): Event-sourced aggregates, decisions, policies, sagas, views, and Z3 proofs
- [`packages/pi-providers`](packages/pi-providers): Model catalog, custom provider manifests, and wire adapters
- [`packages/sdk`](packages/sdk): Effect and Promise SDKs, plus `CheckfuApi`
- [`packages/snapshots`](packages/snapshots): Versioned snapshot codecs
- [`packages/ui`](packages/ui): Dashboard UI components
- [`tools/forge`](tools/forge): OpenAPI, CLI, SDK, and MCP codegen
- [`tools/release`](tools/release): Release packaging and qualification

## License

[Apache 2.0](LICENSE)
