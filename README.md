<p align="left">
  <img src="apps/app/public/favicon.svg" width="44" height="44" alt="Checkfu" />
</p>

# Checkfu

**Open-source managed agents on Cloudflare Workers, SQLite Durable Objects, and Pi.**

[![CI](https://github.com/checkfu/checkfu/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/checkfu/checkfu/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.checkfu.com-black.svg)](https://docs.checkfu.com)

Checkfu is the self-hosted backend for autonomous agents and bots. Deploy it to your Cloudflare account to get durable streaming sessions, persistent repo-backed workspaces, on-demand Linux sandboxes, encrypted Vault credentials, cross-session memory, scheduled and event-driven automations, chat channels, and hard spend limits.

Built on Cloudflare Workers, SQLite Durable Objects, [Pi Durable](https://github.com/earendil-works), [Alchemy](https://alchemy.run), and [Effect](https://effect.website).

## Quickstart

Use macOS or Linux (arm64 or x64) with Node.js 22 or later. [Prepare your Cloudflare account](apps/docs/self-hosting/deploy.mdx#prepare-the-cloudflare-account) with Workers Paid, R2 and a `workers.dev` subdomain. Export your provider key as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` in the same shell.

The npm CLI deploys the latest qualified release. To run the code in this repository, follow [Deploy from source](#deploy-from-source).

```sh
npm install -g checkfu
checkfu deploy
checkfu run "Reply with just the word hello."
```

On first sign-in, choose **OAuth**, keep **All Scopes**, and enable **Account API Token Provisioning** in the browser before approving. Review the deployment plan and enter `y` to deploy.

Open the Dashboard URL printed by `checkfu deploy`. Find the `config.json` path next to **API key** in the same output. Paste only its `api_key` value into the Dashboard’s **API key** field and choose **Sign in**. Keep this root key private. The CLI reads it and the API URL from that file automatically.

Look for `hello` in your terminal. When you pipe the output, the CLI writes JSON with the reply in `text`. On a fresh workspace, `run` selects a model and creates an Agent named `default`. Run the command again to reuse that Agent in a new Session. To continue a conversation, pass `--session` with its Session ID.

If the provider reports missing credentials, set its API key in your shell and rerun `checkfu deploy`. If the selected model uses a different provider, choose one you have access to, for example `checkfu run --model openai/gpt-6.2-sol "Reply with just the word hello."` with an OpenAI key.

## Build an agent in TypeScript

Install the SDK in your project. `new Checkfu()` reads the API URL and key from your environment. Copy both values from the `config.json` path printed by `checkfu deploy`, or create a separate key with `checkfu api-keys create --name quickstart`.

```sh
npm install @checkfu/sdk
export CHECKFU_BASE_URL='https://<api-worker>.workers.dev'
export CHECKFU_API_KEY='...'
```

Save the example as `quickstart.mts`. Choose a `model` your deployment supports (for example, `openai/gpt-6.2-sol` with an OpenAI key), then run `npx tsx quickstart.mts`.

```ts
import Checkfu from "@checkfu/sdk"

const client = new Checkfu()

const agent = await client.agents.create({
  name: "Personal Assistant",
  model: "anthropic/claude-sonnet-5-5",
  system: "Remember user preferences in /mnt/memory/profile and ask before sending external messages.",
})
const memory = await client.memoryStores.create({ name: "profile" })

const session = await client.sessions.create({
  agent: agent.id,
  model_spend_limit_micro_usd: 1_000_000, // $1.00
  resources: [{ type: "memory_store", memory_store_id: memory.id, access: "read_write" }],
})

await client.sessions.events.send(session.id, {
  events: [{ type: "user.message", content: [{ type: "text", text: "What's on my plate today?" }] }],
})

for await (const event of client.sessions.events.stream(session.id)) {
  if (event.type === "agent.message") {
    console.log(event.content.map((b) => b.text).join(""))
  }
  if (event.type === "session.status_idle" || event.type === "session.status_terminated") {
    break
  }
}
```

When a tool requires approval or an app-handled answer (`stop_reason.type === "requires_action"`), the Session pauses at **$0 compute** until your app responds or `requires_action_timeout_seconds` expires. Server-side custom tools can also point to a `url` (returning sync `2xx` or async `202` with a per-call callback token). Fork any Session at any event with zero byte copies using `client.sessions.fork(session.id)`.

To have a coding agent set Checkfu up, point it at your deployment's `/SKILL.md` ([source](apps/api/public/SKILL.md)). `/llms.txt` ([source](apps/api/public/llms.txt)) indexes the docs.

## Core Capabilities

| Capability | Endpoint | What it gives your app |
| :--- | :--- | :--- |
| **Agents** | `/v1/agents` | Versioned prompt, model, reasoning effort, skills, subagents, MCP servers, OpenAPI toolsets, and custom tools. |
| **Sessions** | `/v1/sessions` | Durable Pi conversation with SSE streaming, live approvals, structured outputs, instant forks, and spend guards. |
| **Environments** | `/v1/environments` | On-demand Linux sandbox (`cloud` or `self_hosted` Docker runner) with `unrestricted` or `limited` egress. |
| **Memory stores** | `/v1/memory_stores` | Versioned cross-session UTF-8 files with SHA-256 compare-and-swap, mounted at `/mnt/memory/<name>`. |
| **Files & Artifacts** | `/v1/files`, `/v1/artifacts` | Immutable uploads, saved `/mnt/session/outputs`, versioned file bundles, and Skills (`SKILL.md`). |
| **Vaults & Providers** | `/v1/vaults`, `/v1/provider_credentials` | Isolated `Connection` Durable Objects sealing OAuth grants, API secrets, and model keys outside the sandbox. |
| **Automations** | `/v1/automations` | Cron schedules, polling, and incoming webhooks from GitHub, Linear, Stripe, Notion, and custom apps. |
| **Channels** | `/v1/inbound_channels` | Two-way Slack, Discord, Telegram, Teams, WhatsApp, LINE, Messenger, Viber, and custom bridges with in-chat approvals. |
| **Webhooks** | `/v1/webhooks` | Standard Webhooks HMAC-signed event notifications with retries and delivery logs. |
| **Workspaces, Budgets & Keys** | `/v1/workspaces`, `/v1/budgets`, `/v1/api_keys` | Multi-tenant isolation, hard spend caps with 2x runaway abort, audit logs, and workspace-scoped API keys. |

## Interfaces

Every interface calls the same OpenAPI 3.1 `/v1` HTTP API.

- **CLI (`checkfu`)**: `checkfu deploy`, `checkfu run`, `checkfu sessions connect`, `checkfu channels add`, `checkfu apply`, `checkfu doctor`, `--format`, and field paths with `--transform`. See [`apps/cli`](apps/cli/README.md).
- **TypeScript SDK (`@checkfu/sdk`)**: Promise-first client, optional `@checkfu/sdk/effect`, tree-shakeable `@checkfu/sdk/fetch`, `defineTool` / `runWithLocalTools`, `resumeToolCalls`, and stream helpers. See [`packages/sdk`](packages/sdk/README.md).
- **HTTP & SSE API**: REST and server-sent events under `/v1/*`, plus `GET /openapi.json`.
- **MCP Server**: Streamable HTTP endpoint at `/mcp` exposing `message` for Agent conversations and three Code Mode tools (`search`, `execute_read`, `execute_write`).
- **Agents as Code**: Manage Agents, Environments, Automations, Channels, Memory Stores, and Vaults in Markdown/YAML with `checkfu apply`. See [Agents as code](apps/docs/guides/agents-as-code.mdx).
- **Dashboard**: Effect UI console to inspect live Sessions, approve actions, manage Channels, Vaults, and API keys, and export Agents as code.

## Models & Providers

Every Agent runs on **Pi Durable** inside Cloudflare Durable Objects and works with built-in, workspace-saved, or custom providers:

| Provider | Credentials | Example model |
| :--- | :--- | :--- |
| `anthropic` | `ANTHROPIC_API_KEY` or Vault credential | `anthropic/claude-sonnet-5-5` |
| `openai` | `OPENAI_API_KEY` or Vault credential | `openai/gpt-6.2-sol` |
| `openrouter` | `OPENROUTER_API_KEY` or Vault credential | `openrouter/anthropic/claude-sonnet-5.5` |
| `cloudflare-ai-gateway` | `CLOUDFLARE_GATEWAY_ID` (Workers AI binding or HTTPS) | `cloudflare-ai-gateway/claude-sonnet-5-5` |
| `cloudflare-workers-ai` | `CLOUDFLARE_AI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` | `cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017` |
| Saved workspace providers | `/v1/provider_credentials` (`deepseek`, `google-gemini`, `groq`, `mistral`, `together`, `xai`, `vercel-ai-gateway`, indexed, or custom-described) | `deepseek/deepseek-chat` |
| Custom (`CHECKFU_PROVIDERS`) | `CHECKFU_PROVIDER_SECRET_*` | Any `openai-responses`, `openai-completions`, or `anthropic-messages` endpoint |

Switch models on an idle Session at any time without editing the pinned Agent version.

## Architecture

Direct SQLite Durable Objects with explicit per-object ownership — no D1, no CQRS replay layer.

```mermaid
flowchart LR
  Clients["CLI / SDK / Dashboard / MCP"] --> Api["ApiWorker"]
  Api --> Tenant["TenantWorker\nTenantDO"]
  Api --> Repo["RepoWorker\nRepoLineageDO -> R2"]
  Api --> Session["ApiWorker DOs\nSessionDO, AutomationDO,\nAutomationRunDO, InboundChannels,\nWebhookFanout & Deliverer"]
  Api --> Host["SessionHostWorker (PiHarnessWorker)\nPiSession, SessionWorkspace,\nSessionSandbox, Connection,\nEnvironmentWork"]
  Host --> Codemode["CodemodeSandboxWorker\nCodemodeSandbox (QuickJS)"]
  Host --> Sandbox["Linux Sandbox Container\n(on-demand, unprivileged)"]
```

### Session workspace & tools

```mermaid
flowchart TB
  Session["PiSession DO"] --> FS["SessionWorkspace DO + RepoLineageDO"]
  FS --> W["/workspace (repo-backed, zero-copy fork)"]
  FS --> M["/mnt/memory/<store> (read/write Memory Store)"]
  FS --> A["/mnt/artifacts/<name> (version-pinned Artifact)"]
  FS --> U["/mnt/session/uploads/<name> (read-only uploads)"]
  FS --> S["/mnt/skills/<name> (SKILL.md resources)"]
  FS --> O["/mnt/session/outputs (saved as immutable Files)"]

  Session --> Builtin["File, git & bash -> SessionWorkspace + Linux container"]
  Session --> Code["Codemode -> CodemodeSandboxWorker (QuickJS)"]
  Session --> Ext["MCP & OpenAPI -> Connection DO (Vault credentials + approvals)"]
  Session --> Custom["Custom tools -> URL sync/async callback OR requires_action ($0 pause)"]
```

## Deploy from source

Use the CLI in the checkout you deploy. This also works when the latest npm CLI still sends a retired field such as `harness`. Follow the [Quickstart](#quickstart) account and provider setup, then use Bun 1.4.2 and Node.js 24 from the repository root. Choose an unused stage name to keep this deployment separate from an existing one.

```sh
bun install --frozen-lockfile
bun run checkfu deploy --stage source
bun run checkfu run "Reply with just the word hello."
```

The source CLI deploys the checked-out revision. If a published sandbox image is unavailable, it needs Docker to build one locally. Keep using `bun run checkfu` for this deployment. See [Deploy from source](apps/docs/self-hosting/deploy.mdx#deploy-from-source) for details.

## Development

Copy [`.env.example`](.env.example) to `.env`, set `CHECKFU_API_KEY` and a model provider key, then start the local stack (`:1337` API, `:1338` MCP, `http://app-1340.localhost:1340` Dashboard):

```sh
[ -f .env ] || cp .env.example .env
bun install
bun run dev
```

Common commands:

- `bun run generate` — Regenerate `openapi.json`, TypeScript SDK, CLI commands, and MCP catalog from `CheckfuApi`
- `bun run check && bun run typecheck && bun run knip` — Generated checks, format, lint, dead-code, and TypeScript checks
- `bun run test` — Fast unit tests across packages
- `bun run --cwd apps/api test:workerd test/workerd/PiSession.workerd.ts` — Real `workerd` integration test ($0 local fake provider servers)
- `bun run verify browser` — End-to-end Dashboard checks in Chrome (set `CHROME_PATH`)

### Layout

- [`apps/api`](apps/api): HTTP/SSE API, SQLite Durable Objects, Pi session host, workspaces, Vault connections, automations, channels, and webhooks
- [`apps/app`](apps/app): Effect UI Dashboard Worker (StyleX)
- [`apps/cli`](apps/cli): `checkfu` CLI
- [`apps/docs`](apps/docs): Mintlify source for [docs.checkfu.com](https://docs.checkfu.com)
- [`apps/mcp`](apps/mcp): Streamable HTTP MCP Worker
- [`packages/pi`](packages/pi): In-repo Pi Durable engine, provider catalog/dispatch, OpenAPI & MCP caller, and sandbox container image
- [`packages/domain`](packages/domain): Shared domain types, schemas, IDs, and validation helpers
- [`packages/sdk`](packages/sdk): Promise, Effect, and fetch SDKs + `CheckfuApi`
- [`packages/authoring`](packages/authoring): Markdown/YAML project parser and `checkfu-lock.json` codec
- [`packages/pi/container/workspace-agent`](packages/pi/container/workspace-agent): Unprivileged Go workspace daemon built into the sandbox image
- [`packages/ui`](packages/ui): Shared Dashboard UI components
- [`tools/forge`](tools/forge): OpenAPI, SDK, CLI, and MCP code generator
- [`tools/release`](tools/release): Release packaging and qualification

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup and the checks a change has to pass. Report bugs and ideas through the [issue forms](https://github.com/checkfu/checkfu/issues/new/choose), and security problems privately as [`SECURITY.md`](SECURITY.md) describes.

## License

[Apache 2.0](LICENSE)
