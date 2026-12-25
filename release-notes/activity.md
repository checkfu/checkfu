# See every tool call agents made in a workspace

`GET /v1/activity` lists the tool calls of the workspace's settled runs: when, which agent, Session and run, who the run was for, the tool and its MCP server, the permission it ran under and where that came from, whether someone allowed or denied it, and whether it failed. Filter by `agent_id`, `session_id` and `actor`. `include=inputs` adds each input, cut to 2,000 characters. `from` and `to` pick the time, at most 31 days and by default the last 31, and each request is recorded in the audit log as `activity.listed`. `checkfu activity list` does the same. The capability is named `activity`.

Config changes: none.
