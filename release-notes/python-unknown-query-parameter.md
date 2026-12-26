# The Python client refuses a query parameter the operation does not take

The API ignores a query parameter it does not know, so `client.sessions.events.list(session_id, params={"after": 50})` answered with every event. The Python client now raises `TypeError` before sending, as the TypeScript client does: "sessions.events.list takes no query parameter after. It takes page, limit, …". This holds for every method, `client.pages` and event streams, on `Checkfu` and `AsyncCheckfu`. A parameter that is `None` is still left out.

Breaking: a call that passes an extra name in `params=` raises `TypeError`, where the name was ignored. Remove or correct the name. Write list parameters as the error names them: `types`, not `types[]`, which the API read as the same. To send a parameter this SDK version does not know, install a newer version.

Config changes: none.
