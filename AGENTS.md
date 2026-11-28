# Checkfu repository instructions

Keep implementation work within the approved public contract. Public changes include accepted inputs, emitted outputs, defaults, limits, errors, CLI flags, MCP tools, project files, event ordering and compatibility with supported releases. Obtain a maintainer decision for a public change and record the visible impact, compatibility plan and evidence in `contracts/decisions/`.

Run `bun run contract:check` to check the candidate against its checked-in baseline. Regenerate with `bun run contract:write` only as part of an approved change. Describe changes in terms of Checkfu behavior and user impact. Keep internal product research in private maintainer notes.
