# Agents can search and read their session's earlier turns

Agents now have two built-in tools, `search_history` and `read_history`, that search the session's earlier user and agent messages and read any earlier turn, including turns no longer in the model's context. Both are on by default; turn them off with an `agent_toolset` config that sets `enabled: false`.

Config changes: none
