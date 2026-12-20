# `bun run dev` on Node serves the API's static files and runs code mode

Under `bun run dev` on Node, the dev loader adds a query to every module URL. The API Worker then looked for its static files in the wrong folder, so `/openapi.json` answered 404. Code mode pointed at a sandbox Worker that was never started, so a code-mode tool call failed with `Durable Object "CodemodeSandbox" ... not found`. Both now find the right files.

Config changes: none.
