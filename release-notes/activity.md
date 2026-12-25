# See every tool call agents made in a workspace

`GET /v1/activity` lists the tool calls of the workspace's settled runs: when, which agent, Session and run, who the run was for, the tool and its MCP server, the permission it ran under and where that came from, whether someone allowed or denied it, and whether it failed. Filter by `agent_id`, `session_id` and `actor`. `include=inputs` adds each input, cut to 2,000 characters. `from` and `to` pick the time, at most 31 days and by default the last 31, and a request with `include=inputs` is recorded in the audit log as `activity.listed`. Inputs are the ones the Session's events show. A page holds up to `limit` calls (50, at most 100), a large run goes on over several pages, and `unreadable_calls` counts the calls a page leaves out because their stored event can no longer be read. A named key needs the `activity:read` scope. `checkfu activity list` does the same. The capability is named `activity`.

Config changes: none.
