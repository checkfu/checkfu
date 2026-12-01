# Local static MCP pilot

Install the Checkfu checkout's dependencies with `bun install --frozen-lockfile` and start Docker for the Workerd stack's local container bindings. Run the launcher from the repository root. On Apple silicon, use `ALCHEMY_LOCAL_CONTAINER_PLATFORM=host` to build native images.

```sh
bun run apps/api/test/workerd/StaticMcpPilot.ts
```

The launcher starts one isolated Alchemy Workerd stage and two loopback protocol fixtures. It prints JSON containing the local API URL, a fixture API key, a pinned Agent and Environment, and an explicit Vault credential binding for `reading/echo`. Use the key and Session binding in the Grok server-side relay. Stop the launcher with Ctrl-C after the app run.

The fixture inherits Checkfu's internal Worker service bindings. Checkfu's Vault calls the synthetic MCP server on a dynamically allocated `127.0.0.1` port. Checkfu calls the deterministic custom harness on a second loopback port. The Grok Worker needs network access to the printed Checkfu URL from the same host. Its browser talks to Grok only.

The Session sees only `reading/echo`, and the call waits for approval. Submit `grok-static-pilot` in the Session's initial user message and pass the same text in Grok's authorized capability input. Correlate the approved `agent.mcp_tool_use.tool_use_id` with an `agent.mcp_tool_result` containing `echo:grok-static-pilot`. Grok authenticates the caller and decides whether to approve that exact tool use.

Run `bun run apps/api/test/workerd/StaticMcpPilot.ts --smoke` to exercise Checkfu directly. This mode observes the pending call before approval, checks the returned result and fixture credential, and shuts down the stage. The custom harness makes no model requests.
