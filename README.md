<p align="left">
  <img src="apps/app/public/favicon.svg" width="44" height="44" alt="Checkfu" />
</p>

# Checkfu

**Open-source managed agents for any harness. Runs in your own Cloudflare account.**

[![CI](https://github.com/checkfu/checkfu/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/checkfu/checkfu/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-docs.checkfu.com-black.svg)](https://docs.checkfu.com)

Built on Cloudflare Workers, Durable Objects, [Pi Durable](https://github.com/earendil-works), [Alchemy](https://alchemy.run), and [Effect](https://effect.website).

## Integration catalog coverage

These counts come from the Integrations snapshot installed by this Checkfu checkout. A supported catalog adapter has vendor protocol evidence. The [Integrations guide](apps/docs/guides/incoming-integrations.mdx) covers the incoming setup available in Checkfu.

<!-- catalog-coverage:start -->
| Surface | Listed | Supported | Evidence |
| --- | ---: | ---: | --- |
| Ranked definitions | 500 | 314 | 186 remaining |
| Curated services | 306 | — | Vendor sources in definitions |
| Model providers | 12 | 12 |  |
| Curated MCP servers | 133 | 133 |  |
| Indexed MCP servers | 1494 | 1474 | Credential-free probes |
| Vendor webhook sources | 107 | 35 | Vendor SDK and published example checks |
| Standard Webhooks | 1 | 1 | Reference implementation check |
| Webhook subscriptions | 40 | 12 | Request and response fixtures |
| Polling recipes | 18 | 18 | Vendor response fixtures |
| Polling services | 10 | 10 | Distinct services with a recipe |
| Services with an API base | 258 | 258 |  |
| Credential checks | 250 | 250 | Request and response fixtures |
| API actions | 242 | 242 | Request builders |
| Linked OpenAPI documents | 68 | 68 | Import metadata |
| Channels | 8 | 3 | Vendor SDK and message examples |
| Guided custom surfaces | 4 | 4 | Package forms for MCP, polls, channels, and webhooks |

SDK checks cover agentmail, beehiiv, bigcommerce, brandfetch, clerk, github, linear, paddle, polar, resend, shopify, stripe.
Published vendor examples cover bitbucket, checkr, circleci, customer-io, discourse, docusign, elevenlabs, exa, grafana, hugging-face, lemonsqueezy, loops, mindee, razorpay, slack, smartlead, square, tally, telegram, toggl-track, twilio, typeform, vercel.
Sources awaiting vendor evidence include notion.
<!-- catalog-coverage:end -->

## Quickstart

Requires Node.js 22+, a Cloudflare account (Workers Paid, R2 enabled), and model provider credentials or a [custom harness registration](apps/docs/guides/bring-a-custom-harness.mdx).

```sh
npm install -g checkfu
checkfu deploy
```

`deploy` signs in to Cloudflare, deploys Checkfu, prints your API, MCP, and Dashboard URLs, and saves your connection in `~/.config/checkfu`. Add a model provider key under **Vaults** in the dashboard (or export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` before deploying). Run `checkfu deploy` again to update the server, and `npm install -g checkfu@latest` to update the CLI.

## Interfaces

Every interface calls the same `/v1` HTTP API.

### CLI

Interactive sessions, automations, `checkfu deploy`, resource commands, `--format`, and GJSON `--transform`. See [`apps/cli`](apps/cli/README.md).

```sh
checkfu agents create --name Assistant --model your-model-id
checkfu environments create --name default
checkfu sessions create --agent <agent-id> --environment-id <environment-id>
checkfu sessions connect <session-id>
```

### TypeScript SDK

Promise and Effect clients in [`@checkfu/sdk`](packages/sdk/README.md). Install with `npm install @checkfu/sdk`.

```ts
import Checkfu from "@checkfu/sdk"

const client = new Checkfu({ baseUrl: "https://your-api.workers.dev" })
const session = await client.waitForPending(
  await client.sessions.create({
    agent: "<agent-id>",
    environment_id: "<environment-id>",
  }),
)
await client.sessions.events.send(session.id, {
  events: [
    { type: "user.message", content: [{ type: "text", text: "Write a status report." }] },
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

If `stop_reason.type === "requires_action"`, send the tool answers and reopen the stream with `{ after: event.seq }`.

### HTTP API

REST and SSE under `/v1/*`, plus `GET /openapi.json` for client generation.

```sh
curl -N "https://your-api.workers.dev/v1/sessions/<session-id>/events/stream" \
  -H "Authorization: Bearer $CHECKFU_API_KEY"
```

### MCP

Streamable HTTP tools for any MCP client. With `@modelcontextprotocol/client`, set `{ versionNegotiation: { mode: "auto" } }`.

```json
{
  "mcpServers": {
    "checkfu": {
      "type": "http",
      "url": "https://your-mcp.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${CHECKFU_API_KEY}" }
    }
  }
}
```

### YAML and Markdown

Sync Agent, Environment, Automation, Memory Store, and Vault files through `checkfu-lock.json`. See [Agents as code](apps/docs/guides/agents-as-code.mdx).

```md
---
# agents/support.md
name: Support
model: your-model-id
---

Answer support questions and cite the source you used.
```

```sh
checkfu apply . --dry-run
checkfu apply . --yes
```

### Dashboard

Open the Dashboard URL printed by `checkfu deploy` and sign in with `CHECKFU_API_KEY` to watch live sessions, manage Vaults and Integrations, publish Artifacts, or export Agents as code.

Set `VITE_CHECKFU_INDEXED_MCP=true` when building the Dashboard to show servers from the public MCP registry under **Integrations → Catalog**. Indexed discovery is off by default. The Dashboard shows when each server last answered and lets you review its URL in the new Agent form before saving.

The Integrations repository validates catalog definitions against shared protocol contracts. Checkfu tests representative sign-in, Vault, polling, and delivery journeys. Changes that add services with an existing protocol require no corresponding Checkfu fixture. Use native emulate.dev services for hosted-equivalent journeys where available.

## Resources

| Resource | Endpoint | Purpose |
| :--- | :--- | :--- |
| **Agent** | `/v1/agents` | Harness, model, instructions, and tools. Every edit saves a new version. |
| **Environment** | `/v1/environments` | Sandbox setup and networking policy: `unrestricted`, or `limited` host, MCP, and package allowlists. |
| **Session** | `/v1/sessions` | Conversation, `/workspace` filesystem, and Linux shell bound to a pinned Agent version, Environment, and mounts. |
| **Memory store** | `/v1/memory_stores` | Cross-session UTF-8 files with SHA-256 preconditions, mounted at `/mnt/memory/<name>`. |
| **File** | `/v1/files` | Immutable uploads or saved `/mnt/session/outputs`, downloaded from `GET /v1/files/{id}/content`. |
| **Artifact** | `/v1/artifacts` | Versioned file sets with document collections. Mount in a session, share by signed link, or publish as a sandboxed site. |
| **Vault** | `/v1/vaults` | Scoped secrets and OAuth connectors for MCP servers, OpenAPI toolsets, and workspace requests, isolated in a `Connection` Durable Object. Model provider keys live at `/v1/provider_credentials`. |
| **Automation** | `/v1/automations` | Run workflows on demand, on a schedule, or from [incoming events](apps/docs/guides/incoming-integrations.mdx). Reach an Agent when a step needs one. |
| **Webhook** | `/v1/webhooks` | Standard Webhooks HMAC-signed event subscriptions with Durable Object fan-out, retries, and delivery history. |

## Agent harnesses

Choose a harness when creating or updating an Agent. A Session starts with the harness and model from its pinned Agent version; while idle, you can [choose the next turn's harness and model](apps/docs/concepts/sessions.mdx#change-harness-or-model) without changing the Agent version.

| Harness | Model example | Credential | Where it runs |
| :--- | :--- | :--- | :--- |
| `pi` (default) | `gpt-5.4` | Model provider key | Durable Object |
| `opencode` | `anthropic/claude-sonnet-5-5` | `ANTHROPIC_API_KEY` | Durable Object |
| `custom` | Chosen by your harness | Custom harness bearer token | Operator-configured HTTPS service |
| `deepseek` | `deepseek-flash` | `DEEPSEEK_API_KEY` | Durable Object |
| `antigravity` | `openrouter/deepseek/deepseek-v4.1-flash` | Compatible gateway credentials | Native harness container |
| `grok-build` | `openrouter/deepseek/deepseek-v4.1-flash` | Compatible gateway credentials | Native harness container |
| Provider SDK harnesses | Two choices in the [Agent harness reference](apps/docs/concepts/agents.mdx#harnesses) | Model provider key | Native harness container |

```sh
checkfu agents create --name Reviewer --harness opencode --model anthropic/claude-sonnet-5-5
```

Every harness shares Checkfu's workspace tools, mounts, MCP and OpenAPI toolsets, approvals, and custom tools. `checkfu deploy` pins the native harness container by image digest. See [Bring a custom harness](apps/docs/guides/bring-a-custom-harness.mdx) for the HTTP protocol and an example Worker.

To use OpenRouter with the DeepSeek harness, set `OPENROUTER_API_KEY` on the server and select `openrouter/deepseek/deepseek-v4.1-flash`.

## Architecture

Checkfu chooses which events to route and how to run them. Vendor protocol details live in `@checkfu/integrations`.

| Layer | Packages | Role |
| :--- | :--- | :--- |
| **Harnesses** | [`@checkfu/harnesses`](https://www.npmjs.com/package/@checkfu/harnesses) | Runs agent turns and tool pauses across Durable Objects, containers, and custom endpoints. |
| **Alchemy** | `alchemy`, `@alchemy.run/cloudflare`, `@alchemy.run/domain` | Infrastructure in `alchemy.run.ts` (no `wrangler.toml`) and event-sourced domain logic proved with **Z3**. |
| **Effect & Forge** | `effect`, `@cloudflare/forge` | Single `CheckfuApi` schema generating `openapi.json`, `@checkfu/sdk`, the CLI, and the MCP server. |
| **Cloudflare** | `@cloudflare/computer`, Durable Objects, D1, R2 | Per-session filesystems, Linux shells, Vault connections, and webhooks in Durable Objects; D1 lists; R2 bytes. |

```text
Clients, Dashboard, and MCP ──► ApiWorker ──► D1 lists and R2 storage
                                  │
                                  ├── Pinned Pi ──► PiHarnessWorker / PiSession
                                  │                   └──► CodemodeSandboxWorker (QuickJS)
                                  │
                                  └── Pinned alternate ──► AlternateHarnessWorker
                                                            └── DurableHarnessSession
                                                                ├── DeepSeek
                                                                ├── OpenCode
                                                                ├── Native harness container
                                                                └── Custom HTTPS endpoint

Both runtime Workers ──► SessionWorkspace & Connection Durable Objects
Browser viewers      ──► ContentWorker ──► R2 file and site bytes
```

The Session domain owns turns, approvals, and saved conversation history. The runtime Workers use Cloudflare Agents for Pi and OpenCode and Alchemy for Durable Object bindings and private containers. Native vendor runtimes and registered HTTPS endpoints receive Checkfu tools through their adapter. Checkfu keeps the workspace, approval state, and model receipts for its own provider requests in the deployment.

```text
Session tools
 ├── Filesystem (SessionWorkspace DO)
 │    ├── /workspace/<repo>           ◄── Cloned GitHub repos + scoped git fetch/pull/push
 │    ├── /mnt/memory/<store>         ◄── Read/write or read-only MemoryStore passthrough
 │    ├── /mnt/artifacts/<name>       ◄── Version-pinned read-only Artifact passthrough
 │    ├── /mnt/session/uploads/<name> ◄── Read-only File attachment
 │    ├── /mnt/skills/<name>          ◄── Validated SKILL.md + resources (read-only)
 │    └── /mnt/session/outputs        ──► Saved as Files after a qualifying final reply
 │
 └── Tool execution
      ├── File, git & bash ──► SessionWorkspace DO + on-demand Linux machine
      ├── save_artifact    ──► Save a workspace directory as an Artifact version
      ├── artifact_data    ──► Read/write collections on an Artifact saved in this session
      ├── Pi codemode      ──► CodemodeSandboxWorker (QuickJS, no network/timers)
      ├── MCP & OpenAPI    ──► Connection DO (scoped vault credential + approvals)
      └── Custom tools     ──► Pauses session (requires_action, $0 compute) for app reply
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
- `bun run verify harnesses --full`: Full harness acceptance suite (`ALCHEMY_LOCAL_CONTAINER_PLATFORM=host` on Apple silicon)
- `bun run verify browser` exercises the Dashboard in Chrome. Set `CHROME_PATH` to the Chrome executable.
- `bun run persisted:check` compares persisted shape digests with the committed lock.
- `bun run release:build --prepare <dir>` builds `checkfu` and `@checkfu/sdk` tarballs into an empty directory. Use `--qualify` in place of `--prepare` to run the package checks and write the qualification record.

During development, Checkfu’s private workspaces pin `@checkfu/integrations` to a full commit SHA in the Bun workspace catalog. Integrations changes merge upstream before Checkfu moves the pin. Build and test tarballs during development. When external consumers need an integrations release, increment its patch version by one and publish it from the matching tag. For a planned Checkfu Server release, publish changed packages in dependency order, pin their exact npm versions, and qualify the resulting server revision.

Run the **Candidate verification** workflow with the full commit SHA, group `all`, and a stable `deployment_tag` such as `v1.2.3`. The bundle also requires access to the latest release manifest and published workspace and native container images for the selected commit.

Download the packages, report, and deployment bundle from these artifacts.

- `candidate-packages-<run-id>-<attempt>` contains the `checkfu` and `@checkfu/sdk` npm tarballs and their `qualified.json` integrity record.
- `verification-<group>-<run-id>` contains the evidence for one verification group.
- `release-verification-<run-id>-<attempt>` contains the combined release gate matrix and summary.
- `deployment-bundle-<tag>-<attempt>` contains `checkfu-source.tar.gz` and `checkfu-release.json`. The manifest records the source and storage-lock digests, the qualified package integrities, and the workspace and native container image digests.

Candidate verification exercises the selected source and packages. For a managed update, the installed CLI also checks that the release manifest allows the previously applied source revision.

### Layout

- [`apps/api`](apps/api): HTTP/SSE API, domain host, harness adapters, workspaces, connections, webhooks, content Worker
- [`apps/app`](apps/app) contains the Dashboard Worker and its [Effect UI frontend](apps/app/src/effect-ui/entry.ts), styled with StyleX.
- [`apps/cli`](apps/cli): `checkfu` CLI
- [`apps/docs`](apps/docs): Mintlify source for [docs.checkfu.com](https://docs.checkfu.com)
- [`apps/mcp`](apps/mcp): Generated HTTP MCP Worker
- [`contracts`](contracts): Public API, SDK, CLI, MCP, and schema compatibility baselines
- [`packages/authoring`](packages/authoring): Markdown/YAML project parser, validator, and `checkfu-lock.json` codec
- [`packages/domain`](packages/domain): Event-sourced aggregates, decisions, policies, sagas, views, and Z3 proofs
- [`checkfu/harnesses`](https://github.com/checkfu/harnesses): Durable harness sessions, runtime adapters, provider routing, and the bring-your-own-harness protocol
- [`packages/sdk`](packages/sdk): Effect and Promise SDKs, plus `CheckfuApi`
- [`packages/snapshots`](packages/snapshots): Versioned snapshot codecs
- [`packages/ui`](packages/ui): Dashboard UI components
- [`tools/forge`](tools/forge): OpenAPI, CLI, SDK, and MCP codegen
- [`tools/release`](tools/release): Release packaging and qualification

## License

[Apache 2.0](LICENSE)
