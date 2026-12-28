# The agent harness field is gone

Every agent runs on the same runtime, Pi, so there is nothing to choose. `harness`, whose only value was `pi`, is removed from agents, the agent on a session, a session's runtime, `POST /v1/sessions/{session_id}/runtime` and `GET /v1/models`, and from the SDKs, the CLI, the MCP tools and the Dashboard's forms and details. Agents saved before work as they did.

`checkfu apply`, `checkfu run` and exported agent files leave `harness` out. Lock files keep their hashes, so an unchanged agent still shows as unchanged.

`checkfu doctor --probe --model MODEL` works on its own; it also needed `--harness pi`. The report of `checkfu doctor` has one `models` object with `status`, `sample_models`, `error_message` and `probe`, in place of the `harnesses` list that always held one entry.

Breaking: a request that still sends `harness` in its body is refused with 400. Remove it from agent files and from requests that create or update an agent before the upgrade. Release 0.0.9 refuses `POST /v1/sessions/{session_id}/runtime` without `harness`, and this release refuses it with one: remove the field there when you upgrade the server.

Breaking: agents, a session's `agent` and a session's `runtime` have no `harness` in API responses and SDK types. Its value was always `pi`; remove the code that reads it.

Breaking: the `checkfu` command and the TypeScript Effect client of release 0.0.9 or older cannot read an agent or a session from a server of this release, because they require `harness` in the answer. Upgrade them right after the server. If `checkfu run` reports an unknown `harness` field, use the CLI that matches the server. If the latest npm release still sends it, use `bun run checkfu` in the checkout you deployed. The Promise client and the Python client do not check answers and read them as before.

Breaking: `checkfu run` and `checkfu doctor` refuse `--harness` as an unknown flag. Remove it from scripts. A script that read `.harnesses[0].status` from the report of `checkfu doctor` reads `.models.status`.

Breaking: `AGENT_HARNESSES` and `SessionRuntimeSelection` are no longer exported from `@checkfu/sdk/effect` and `@checkfu/sdk/Schemas`. Delete code that uses `AGENT_HARNESSES`. In place of `SessionRuntimeSelection`, use `AgentModel` for the model.

Config changes: none
