# Filter warnings by session or webhook

Warnings about waiting messages, unreachable runtimes and archived turns now use `session_id` instead of `sessionId`. Skipped webhook warnings use `webhook_id` instead of `webhookId`. Update saved log queries that use the old keys.

Config changes: none.
