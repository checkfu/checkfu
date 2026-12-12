<p align="left">
  <img src="apps/app/public/favicon.svg" width="44" height="44" alt="Checkfu" />
</p>

# Checkfu

**Open-source managed agent & autonomous bot core. Built on Cloudflare Workers, SQLite Durable Objects, and Pi Durable.**

[![CI](https://github.com/checkfu/checkfu/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/checkfu/checkfu/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.checkfu.com-black.svg)](https://docs.checkfu.com)

Build an autonomous assistant or bot application in an afternoon. Checkfu runs on your Cloudflare account and provides keyed durable sessions (SSE & hibernatable WebSockets), session-attached routines with zero-LLM watch scripts, thin inbound channels, unified human-in-the-loop interactions, versioned cross-session memory, on-demand Linux sandboxes, isolated Vault credentials, instant zero-copy forks, and hard actual-spend caps.

## Quickstart

Requires Node.js 22+, a Cloudflare account (Workers Paid, R2 enabled), and a model provider API key.

```sh
npm install -g checkfu
checkfu deploy
checkfu run "Draft a weekly briefing and save it to /mnt/session/outputs/briefing.md"
```

## Build a bot app in ~25 lines

```ts
import Checkfu from "@checkfu/sdk"

const client = new Checkfu({
  baseURL: process.env.CHECKFU_BASE_URL,
  apiKey: process.env.CHECKFU_API_KEY,
})

const agent = await client.agents.create({
  name: "Personal Assistant",
  model: "anthropic/claude-sonnet-5-5",
  system: "Remember preferences in /mnt/memory/profile and confirm before external actions.",
})
const env = await client.environments.create({ name: "default" })
const memory = await client.memoryStores.create({ name: "profile" })

// Idempotently attach a durable session to any conversation key + mint a browser-safe token
const { session, session_token } = await client.sessions.upsertByKey("user:alice:main", {
  agent: agent.id,
  environment_id: env.id,
  resources: [{ type: "memory_store", memory_store_id: memory.id, access: "read_write" }],
  issue_token: true,
})

await client.sessions.events.send(session.id, {
  events: [
    {
      type: "user.message",
      content: [{ type: "text", text: "What's on my plate today?" }],
      actor: { id: "user_alice", name: "Alice", kind: "user" },
    },
  ],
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

## Core Primitives

| Primitive | Endpoint | What it gives your app |
| :--- | :--- | :--- |
| **Agents** | `/v1/agents` | Versioned prompt, model, reasoning effort, skills, subagents, MCP servers, OpenAPI toolsets, built-in tools (`web_search`, `web_fetch`, `remember`, workspace/bash/codemode), and custom tools. |
| **Keyed Sessions** | `/v1/sessions`, `/v1/sessions/by-key/:key` | Durable Pi conversation with SSE (`/events/stream`), hibernatable WebSockets (`/ws`), scoped `ses_tok_` tokens, zero-copy forks, and hard actual-spend limits. |
| **Routines** | `/v1/sessions/:id/schedules` | Cron or one-shot schedules attached directly to a session with zero-LLM `watch_command` change gates, quiet hours, and `background_model`. |
| **Interactions** | `/v1/sessions/:id/interactions`, `/v1/interactions` | Non-blocking approvals, questions, secret requests, and handoffs with atomic first-writer-wins resolution and `?needs_input=true` session filtering. |
| **Channels** | `/v1/channels`, `/v1/channels/:id/ingress` | Thin signed ingress (Slack, Telegram, Email, HTTP) with 24h dedupe, sender allowlists, and keyed session routing. |
| **Memory & Artifacts** | `/v1/memory_stores`, `/v1/files`, `/v1/artifacts` | Content-addressed versioned memory (`/mnt/memory/<name>`), immutable files, outputs, and versioned Skills/Artifacts. |
| **Environments & Vaults** | `/v1/environments`, `/v1/vaults`, `/v1/provider_credentials` | On-demand unprivileged Linux containers (`cloud` or `self_hosted`) and isolated `Connection` DO secret custody. |
| **Webhooks** | `/v1/webhooks` | Standard Webhooks HMAC-signed notifications with Durable Object fan-out and retries. |

## Architecture

4 Cloudflare Workers with direct SQLite Durable Objects—zero D1, zero CQRS replay layers:

```text
Clients, Dashboard, MCP ──► ApiWorker ──► TenantWorker (TenantDO: metadata, keys, channels, inbox, usage, budgets, audit)
                              │       ├── SessionDO (event log, step journal, schedules, interactions, WebSockets, outbox)
                              │       ├── RepoWorker (RepoLineageDO: SHA-256 blobs/trees/commits/refs in R2)
                              │       └── WebhookFanout & WebhookDeliverer
                              │
                              └──► SessionHostWorker (isolated secrets & provider API keys)
                                     ├── PiSession DO (Pi Durable engine + subagents)
                                     ├── CodemodeSandbox (QuickJS script execution)
                                     ├── SessionWorkspace DO + on-demand Linux SandboxMachine
                                     └── Connection DO (Vault OAuth grants & API secrets)
```

## Interfaces

Every interface is generated from the single OpenAPI 3.1 contract (`CheckfuApi`):

- **CLI (`checkfu`)**: `deploy`, `run`, `apply`, `doctor`, `runner`, and all resource commands. See [`apps/cli`](apps/cli/README.md).
- **TypeScript SDK (`@checkfu/sdk`)**: Promise-first client (optional `@checkfu/sdk/effect`), `defineTool` / `runWithLocalTools`, and stream fold helpers. See [`packages/sdk`](packages/sdk/README.md).
- **HTTP, SSE & WebSockets**: REST under `/v1/*`, `GET /v1/sessions/:id/events/stream`, `GET /v1/sessions/:id/ws`, and `GET /openapi.json`.
- **MCP Server**: Streamable HTTP at `/mcp` with 3-tool Code Mode (`search`, `execute_read`, `execute_write`) and generated API tools.
- **Dashboard**: Effect UI console for sessions, interactions, vaults, channels, and artifacts.

## Development

```sh
[ -f .env ] || cp .env.example .env
bun install
bun run dev
```

Key commands:

- `bun run generate` — Regenerate OpenAPI, TypeScript SDK, CLI, and MCP from `CheckfuApi`
- `bun run check && bun run typecheck && bun run knip` — Format, lint, dead-code, and TypeScript checks
- `bun run test` — Unit tests across packages
- `bun run --cwd apps/api test:workerd test/workerd/PiSession.workerd.ts` — Real `workerd` suite ($0 local fake providers)

## License

[Apache 2.0](LICENSE)
