# The local dev stack serves the API on :1337

`bun run dev` now serves the API Worker on `:1337`, which is where the README, the quickstart and the CLI's default base URL point. Before, the internal Workers started first and took `:1337` and the ports after it, so the API ended up on a later port and `checkfu agents list` with no saved deployment got a schema error. The internal Workers now have their own ports on `:1339` (Session host), `:1341` (Tenant), `:1342` (Codemode sandbox) and `:1343` (Repo). If another program already holds a port, that Worker still moves to the next free one.

Config changes: none.
