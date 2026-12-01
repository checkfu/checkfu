# Local static MCP pilot

Install the Checkfu checkout's dependencies with `bun install --frozen-lockfile` and start Docker for the Workerd stack's local container bindings. Run the launcher from the repository root. On Apple silicon, use `ALCHEMY_LOCAL_CONTAINER_PLATFORM=host` to build native images.

```sh
pilot_dir=$(mktemp -d)
bun run apps/api/test/workerd/StaticMcpPilot.ts --config-out "$pilot_dir/relay.json"
```

The launcher starts one isolated Alchemy Workerd stage and two loopback protocol fixtures. It creates a new mode-0600 config file with the local API URL, fixture API key, pinned Agent and Environment, and explicit Vault credential binding for `reading/echo`. Use a fresh path and pass the file to the Grok server-side relay after the `ready` record appears. For the Examples integration test, set `GROK_CHECKFU_ECHO_PILOT` to that path. Stop the launcher with Ctrl-C and remove the config file after the app run.

Stdout contains JSON lines with `type` and `upstream_tool_calls`. The `ready` record follows the config write, each `calls` record counts an actual upstream tool handler invocation, and `stopped` carries the final count. Initialize and discovery traffic do not enter the count. In the two-Session Grok test, expect the count to go from zero to one after approval and to finish at one after signed removal withholds approval in the second Session.

The fixture inherits Checkfu's internal Worker service bindings. Checkfu's Vault calls the synthetic MCP server on a dynamically allocated `127.0.0.1` port. Checkfu calls the deterministic custom harness on a second loopback port. The Grok Worker needs network access to the Checkfu URL in the config file from the same host. Its browser talks to Grok only.

The Session sees only `reading/echo`, and the call waits for approval. Submit `grok-static-pilot` in the Session's initial user message and pass the same text in Grok's authorized capability input. Correlate the approved `agent.mcp_tool_use.tool_use_id` with an `agent.mcp_tool_result` containing `echo:grok-static-pilot`. Grok authenticates the caller and decides whether to approve that exact tool use.

Run `bun run apps/api/test/workerd/StaticMcpPilot.ts --smoke` to exercise Checkfu directly. This mode observes the pending call before approval, checks the returned result and fixture credential, emits `smoke_pass`, and shuts down the stage. `--config-out` is optional in smoke mode. The custom harness makes no model requests.
