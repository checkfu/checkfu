# Name the person a message to an agent is from

`POST /v1/agents/{agent_id}/message` and the MCP server's `message` tool take an optional `actor`, as a run or a `user.message` already does. An agent that passes on messages of several people can now keep them apart in one conversation: each sender's messages get turns of their own, the run names the person, and only that person can answer its approvals. The CLI has it as `--actor`. Without it, nothing changes.

Config changes: none.
