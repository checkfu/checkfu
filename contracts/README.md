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

## Review workflow

Agents can prepare proposed changes and their evidence in a draft PR. Show the owner the affected SDK, YAML, HTTP, MCP and event behavior, including defaults, errors, ordering, retries and reconnect behavior. Include which released clients remain supported.

The owner must explicitly approve the proposed behavior and the final revision before an agent treats the change as ready to merge. Record that approval separately from the automated check and decision file, including when an agent operates through the owner's account. Changes to the review rules, baseline, comparison and fixtures follow the same review process.

Before merging, verify that required checks ran on the reviewed head against the current base. Recheck the candidate if the base advances.

Public event, cursor, retry, and default changes also need runtime fixtures for behavior that shape extraction cannot observe. A new member of a closed union can affect older SDKs and requires the same review.

When editing the contract collector, regenerate the baseline with the candidate collector. The pull request runs the transition validator from the base revision. It runs the candidate package builder and both collectors in separate processes and requires a package and a valid snapshot from each applicable step. The validator reads both baselines and the candidate decisions from fixed Git revisions before building the SDK. It checks that tracked files stay unchanged throughout collection. Both collectors measure the same candidate SDK and repository files. The workflow executes repository build and collector code, and the contract owner reviews changes to that code and its enforcement. The base collector checks the public changes it can see. It then runs the candidate collector against that same tree and checks changes in measurement. The workflow separately runs the candidate's baseline check, which is also used after merge.

Add a decision for each nonempty comparison using its printed digests. Review the base collector’s public changes first, then review the measurement changes for new coverage, lost coverage, or a revised fingerprint. Include evidence for any observable product changes in either comparison. After rebasing, regenerate the baseline and update the decisions using the new comparison outputs.
