# search_history covers the whole session, tool results included

`search_history` now searches a full-text index of the session's user messages, agent messages and tool results, not a substring scan of the newest 500 events. Words match by stem, and the best matches come first. The tool takes `author` (`user`, `agent` or `tool`), `turn_after`, `turn_before` and `limit` (up to 30). An existing session is indexed on its first search. `read_history` now reads a turn's tool results too.

Config changes: none
