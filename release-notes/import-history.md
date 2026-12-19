# Bring an existing conversation into a session

`POST /v1/sessions/{id}/import-history` writes a conversation held elsewhere into a session that has no turn yet. The messages become `user.message` and `agent.message` events marked `imported: true`, at their original times. On the session's first turn, the agent continues from the summary and the newest imported exchanges. Each call takes up to 1,000 messages. The first call sends `append: false` and an optional `summary`; each next call sends `append: true` and the `cursor` the previous call answered. Repeating a call answers as before without importing twice. A call that differs from one already taken, or that comes after the first turn, is refused with `409`.

Config changes: none. Session storage gains a `history_imports` table (migration 19).
