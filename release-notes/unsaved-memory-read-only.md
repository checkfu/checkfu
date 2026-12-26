# Unsaved memory text stays when a store becomes read-only

When a session's memory store becomes read-only while files in it are unsaved, through an Agent version or because it was archived, their folder moves to `/mnt/unsaved-memory` and the agent is told where it is.

Config changes: none
