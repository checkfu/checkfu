# Public contract

The baseline records the HTTP operation and schema shapes, apply schemas, management MCP tool descriptors, packaged SDK declarations and export map, and generated CLI commands. It is independent of the persisted storage lock. Existing API, SDK, CLI, authoring and MCP journeys exercise runtime behavior alongside this shape check.

Run `bun run contract:check` before submitting a change. For an approved public change, run `bun run contract:write`, inspect the changed entries, and add a new JSON decision under `contracts/decisions/`. The PR check prints the digests to put in the decision.

| Field | Contents |
| --- | --- |
| `before` | Previous contract digest from the PR check |
| `after` | Candidate contract digest from the PR check |
| `change` | The visible behavior that changes |
| `compatibility` | Which client/server pairs remain supported and how callers can migrate |
| `evidence` | Independent contract fixtures or verification runs exercising the change |

The contract owner reviews the final diff and its evidence. Public event, cursor, retry, and default changes also need runtime fixtures for behavior that shape extraction cannot observe. A new member of a closed union can affect older SDKs and requires the same review.
