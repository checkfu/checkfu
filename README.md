<p align="left">
  <img src="apps/app/public/favicon.svg" width="44" height="44" alt="Checkfu" />
</p>

# Checkfu

**Open-source managed agent & autonomous bot core. Built on Cloudflare Workers, SQLite Durable Objects, and Pi Durable.**

[![CI](https://github.com/checkfu/checkfu/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/checkfu/checkfu/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.checkfu.com-black.svg)](https://docs.checkfu.com)

Build an autonomous personal assistant or bot application in an afternoon. Checkfu gives your UI every hard backend primitive out of the box—durable streaming sessions, versioned cross-session memory, an on-demand Linux computer and QuickJS sandbox, OAuth-connected apps with human approvals, scheduled and webhook-driven routines, shareable artifacts with structured data, instant zero-copy session forks, and hard spend limits—deployed straight into your own Cloudflare account.

Built on Cloudflare Workers, SQLite Durable Objects, [Pi Durable](https://github.com/earendil-works), [Alchemy](https://alchemy.run), and [Effect](https://effect.website).

## Quickstart

Requires Node.js 22+, a Cloudflare account (Workers Paid, R2 enabled), and a model provider API key.

```sh
npm install -g checkfu
checkfu deploy
```

`deploy` signs in to Cloudflare, deploys Checkfu, prints your API, MCP, and Dashboard URLs, and saves your connection in `~/.config/checkfu`. Add a model provider key under **Vaults** in the dashboard (or export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` before deploying). Run `checkfu deploy` again to update the server, and `npm install -g checkfu@latest` to update the CLI.

Send your first prompt from the terminal:

```sh
checkfu run "Draft a weekly briefing and save it to /mnt/session/outputs/briefing.md"
```

## Build a bot app in an afternoon

Wire any web, mobile, Slack, or Telegram UI to Checkfu in ~20 lines of TypeScript:

```ts
import Checkfu, { defineTool, runWithLocalTools } from "@checkfu/sdk"

const client = new Checkfu({
  baseURL: process.env.CHECKFU_BASE_URL,
  apiKey: process.env.CHECKFU_API_KEY,
})

// 1. Define a versioned bot with memory, tools, and any model provider
const agent = await client.agents.create({
  name: "Personal Assistant",
  model: "anthropic/claude-sonnet-5-5",
  system: "Remember user preferences in /mnt/memory/profile and ask before sending external messages.",
})
const env = await client.environments.create({ name: "default" })
const memory = await client.memoryStores.create({ name: "profile" })

// 2. Start a durable session with mounted memory and a hard spend cap
const session = await client.sessions.create({
  agent: agent.id,
  environment_id: env.id,
  model_spend_limit_micro_usd: 1_000_000, // $1.00
  resources: [{ type: "memory_store", memory_store_id: memory.id, access: "read_write" }],
})

// 3. Send a message and stream live events (reconnectable via monotonic seq)
await client.sessions.events.send(session.id, {
  events: [{ type: "user.message", content: [{ type: "text", text: "What's on my plate today?" }] }],
})

for await (const event of await client.sessions.events.stream(session.id)) {
  if (event.type === "agent.message") {
    console.log(event.content.map((b) => b.text).join(""))
  }
  if (event.type === "session.status_idle" || event.type === "session.status_terminated") {
    break
  }
}
```

When a tool requires approval or an application-handled custom tool call (`stop_reason.type === "requires_action"`), the session pauses at **$0 compute** until your app sends the answer and reopens the stream with `{ after: event.seq }`. Fork any conversation at any event with zero byte copies using `client.sessions.fork(session.id)`.

## Core Capabilities

| Capability | Endpoint | What it gives your app |
| :--- | :--- | :--- |
| **Agents** | `/v1/agents` | Versioned prompt, model, reasoning effort, skills, subagents, MCP servers, OpenAPI toolsets, and custom tools. |
| **Sessions** | `/v1/sessions` | Durable Pi conversation with monotonic SSE streaming, live tool approvals, instant zero-copy forks, and spend guards. |
| **Environments** | `/v1/environments` | On-demand Linux container (`cloud` or `self_hosted` Docker runner) with `unrestricted` or `limited` egress allowlists. |
| **Memory stores** | `/v1/memory_stores` | Versioned cross-session UTF-8 files with SHA-256 compare-and-swap, mounted directly at `/mnt/memory/<name>`. |
| **Files & Artifacts** | `/v1/files`, `/v1/artifacts` | Immutable uploads, saved `/mnt/session/outputs`, and versioned interactive web artifacts with structured document collections and signed/published URLs. |
| **Vaults & Providers** | `/v1/vaults`, `/v1/provider_credentials` | Isolated `Connection` Durable Objects holding OAuth grants, API secrets, and model provider keys—never exposed to the container shell. |
| **Automations** | `/v1/automations` | Cron schedules, polling triggers, and incoming webhooks from GitHub, Slack, Linear, Stripe, and custom apps—waking an Agent only when needed. |
| **Webhooks** | `/v1/webhooks` | Standard Webhooks HMAC-signed event notifications with Durable Object fan-out, retries, and delivery logs. |

## Interfaces

Every interface talks to the same OpenAPI 3.1 `/v1` HTTP API.

- **CLI (`checkfu`)**: `checkfu deploy`, `checkfu run`, `checkfu sessions connect`, `checkfu apply`, `checkfu doctor`, `--format`, and GJSON `--transform`. See [`apps/cli`](apps/cli/README.md).
- **TypeScript SDK (`@checkfu/sdk`)**: Promise-first client (with optional `@checkfu/sdk/effect`), `defineTool` / `runWithLocalTools`, and stream fold helpers. See [`packages/sdk`](packages/sdk/README.md).
- **Python SDK (`checkfu`)**: Generated typed Python client in [`packages/sdk-python`](packages/sdk-python).
- **HTTP & SSE API**: REST and server-sent events under `/v1/*`, plus `GET /openapi.json`.
- **MCP Server**: Streamable HTTP endpoint at `/mcp` exposing 3-tool Code Mode (`search`, `execute_read`, `execute_write` with manifest enforcement) plus generated resource tools.
- **Agents as Code**: Manage Agents, Environments, Automations, Memory Stores, and Vaults in Markdown/YAML with `checkfu apply`. See [Agents as code](apps/docs/guides/agents-as-code.mdx).
- **Dashboard**: Effect UI web console to inspect live sessions, approve actions, manage Vaults and provider keys, and publish Artifacts.

## Models & Providers

Every Agent runs on **Pi Durable** inside Cloudflare Durable Objects and works with any supported provider:

| Provider | Credentials | Example model |
| :--- | :--- | :--- |
| `anthropic` | `ANTHROPIC_API_KEY` or Vault credential | `anthropic/claude-sonnet-5-5` |
| `openai` | `OPENAI_API_KEY` or Vault credential | `openai/gpt-5.4` |
| `openrouter` | `OPENROUTER_API_KEY` or Vault credential | `openrouter/anthropic/claude-sonnet-5.5` |
| `cloudflare-ai-gateway` | `CLOUDFLARE_GATEWAY_ID` (Workers AI binding or HTTPS) | `cloudflare-ai-gateway/claude-sonnet-5-5` |
| `cloudflare-workers-ai` | `CLOUDFLARE_AI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` | `cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017` |
| Custom (`CHECKFU_PROVIDERS`) | `CHECKFU_PROVIDER_SECRET_*` | Any `openai-responses`, `openai-completions`, or `anthropic-messages` endpoint |

Switch models on an idle Session at any time without editing the pinned Agent version.

## Architecture

Direct SQLite Durable Objects with explicit per-object ownership—zero D1, zero CQRS replay layers, and zero multi-harness translation adapters.

```text
Clients, Dashboard, MCP ──► ApiWorker ──► TenantDO (metadata, keys, usage, budgets, audit)
                              │       ├── SessionDO (event log, step journal, SSE, outbox)
                              │       ├── AutomationDO & AutomationRunDO (schedules, triggers, runs)
                              │       ├── RepoLineageDO (content-addressed blobs/trees/commits/refs in R2)
                              │       └── WebhookFanout & WebhookDeliverer
                              │
                              └──► SessionHostWorker (PiHarnessWorker)
                                     ├── PiSession DO (Pi Durable turn loop + subagents)
                                     ├── CodemodeSandbox (QuickJS script execution)
                                     ├── SessionWorkspace DO + on-demand Linux SandboxMachine
                                     └── Connection DO (isolated Vault secrets & OAuth tokens)

Browser viewers ──► ContentWorker ──► R2 file & published artifact bytes
```

### Session workspace & tools

```text
Session tools
 ├── Filesystem (SessionWorkspace DO + RepoLineageDO)
 │    ├── /workspace                  ◄── Persistent repo-backed working tree (instant zero-copy fork)
 │    ├── /mnt/memory/<store>         ◄── Read/write or read-only Memory Store passthrough
 │    ├── /mnt/artifacts/<name>       ◄── Version-pinned read-only Artifact passthrough
 │    ├── /mnt/session/uploads/<name> ◄── Read-only File attachments
 │    ├── /mnt/skills/<name>          ◄── Validated SKILL.md + resources (read-only)
 │    └── /mnt/session/outputs        ──► Saved as immutable Files after each turn
 │
 └── Tool execution
      ├── File, git & bash ──► SessionWorkspace DO + on-demand unprivileged Linux container
      ├── save_artifact    ──► Save a workspace directory as a shareable Artifact version
      ├── artifact_data    ──► Read/write structured collections on a Session Artifact
      ├── Pi codemode      ──► QuickJS sandbox (no network/timers)
      ├── MCP & OpenAPI    ──► Connection DO (scoped Vault credentials + approval pauses)
      └── Custom tools     ──► Pauses session (requires_action, $0 compute) for app reply
```

## Development

Copy [`.env.example`](.env.example) to `.env`, set `CHECKFU_API_KEY` and a model provider key, then start the local stack (`:1337` API, `:1338` MCP, `http://app-1340.localhost:1340` Dashboard):

```sh
[ -f .env ] || cp .env.example .env
bun install
bun run dev
```

Common commands:

- `bun run generate` — Regenerate `openapi.json`, TypeScript SDK, Python SDK, CLI commands, and MCP tools from `CheckfuApi`
- `bun run check && bun run typecheck && bun run knip` — Lint, format, dead-code, and full TypeScript checks
- `bun run test` — Fast unit tests across packages
- `bun run --cwd apps/api test:workerd test/workerd/PiSession.workerd.ts` — Real `workerd` integration test ($0 local fake provider servers)
- `bun run verify browser` — End-to-end Dashboard checks in Chrome (set `CHROME_PATH`)

### Layout

- [`apps/api`](apps/api): HTTP/SSE API, SQLite Durable Objects, Pi session host, workspaces, Vault connections, automations, webhooks, and Content Worker
- [`apps/app`](apps/app): Effect UI Dashboard Worker (StyleX)
- [`apps/cli`](apps/cli): `checkfu` CLI
- [`apps/docs`](apps/docs): Mintlify source for [docs.checkfu.com](https://docs.checkfu.com)
- [`apps/mcp`](apps/mcp): Streamable HTTP MCP Worker
- [`packages/pi`](packages/pi): In-repo Pi Durable engine, provider catalog/dispatch, OpenAPI & MCP caller, and sandbox container image
- [`packages/domain`](packages/domain): Shared domain types, schemas, IDs, and validation helpers
- [`packages/sdk`](packages/sdk): Promise and optional Effect SDKs + `CheckfuApi`
- [`packages/sdk-python`](packages/sdk-python): Generated Python SDK
- [`packages/authoring`](packages/authoring): Markdown/YAML project parser and `checkfu-lock.json` codec
- [`packages/workspace-agent`](packages/workspace-agent): Unprivileged Go workspace daemon for sandbox containers
- [`packages/ui`](packages/ui): Shared Dashboard UI components
- [`tools/forge`](tools/forge): OpenAPI, SDK, CLI, and MCP code generator
- [`tools/release`](tools/release): Release packaging and qualification

## License

[Apache 2.0](LICENSE)
