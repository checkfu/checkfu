# Public contract

The baseline records inbound HTTP operations, outbound Webhook operations, HTTP schema shapes, apply schemas, management MCP tool descriptors, packaged SDK declarations and export map, and generated CLI commands. It is independent of the persisted storage lock. Existing API, SDK, CLI, authoring and MCP journeys exercise runtime behavior alongside this shape check.

Run `bun run contract:check` before submitting a change. For an approved public change, run `bun run contract:write`, inspect the changed entries, and add a new JSON decision under `contracts/decisions/`. The PR check prints the digests to put in the decision.

| Field | Contents |
| --- | --- |
| `before` | Previous contract digest from the PR check |
| `after` | Candidate contract digest from the PR check |
| `change` | The visible behavior that changes |
| `compatibility` | How the change affects callers and what they need to send or handle |
| `evidence` | Independent contract fixtures or verification runs exercising the change |

## Review a public change

Describe the observable effects alongside the verification evidence. Cover the affected HTTP operations, SDK types and behavior, CLI commands, MCP tools, and YAML definitions. Include changes to defaults, errors, event ordering, retries, and reconnect behavior.

Review the decision against the candidate that will merge. Use focused runtime journeys for behavior that shape extraction cannot see. Check that the required evidence applies to the reviewed revision and its merge with the current base. Changes to the collector and its fixtures receive the same review.

### Changes to the collector

When editing the contract collector, regenerate the baseline with the candidate collector. The pull request runs the transition validator from the base revision. It runs the candidate package builder and both collectors in separate processes and requires a package and a valid snapshot from each applicable step. The validator reads both baselines and the candidate decisions from fixed Git revisions before building the SDK. It checks that tracked files stay unchanged throughout collection. Both collectors measure the same candidate SDK and repository files. The workflow executes repository build and collector code, and the contract owner reviews changes to that code and its enforcement. The base collector checks the public changes it can see. It then runs the candidate collector against that same tree and checks changes in measurement. The workflow separately runs the candidate's baseline check, which is also used after merge.

Add a decision for each nonempty comparison using its printed digests. Review the base collector’s public changes first, then review the measurement changes for new coverage, lost coverage, or a revised fingerprint. Include evidence for any observable product changes in either comparison. After rebasing, regenerate the baseline and update the decisions using the new comparison outputs.

## Inspect a changed entry

Use the entry name to narrow the source diff between the pull request base and its merge candidate. For an HTTP schema, extract the named component from both generated OpenAPI documents. This example shows the changed fields and alternatives in the Webhook envelope.

```bash
(
  set -euo pipefail
  base=$(git merge-base HEAD origin/main)
  git show "${base}:openapi.json" | jq -S '.components.schemas.WebhookEventEnvelope'
  git show HEAD:openapi.json | jq -S '.components.schemas.WebhookEventEnvelope'
)
```

For an SDK declaration, inspect the named source module and check the installed package fixture when the change affects caller types. For example, a change to the request body alias in `Runtime.d.ts` can be followed through `packages/sdk/src/Runtime.ts` and the generated resource methods. The packed SDK check resolves those declarations from the same entry points an application imports.

Use the focused runtime fixture to verify effects such as retry, ordering, or error handling. When the base revision is unavailable locally, use the pull request's source diff and the entry names printed by its required check.

## Retained data

Run `bun run persisted:check` to test the current readers against the stored formats. If a format changes, keep every existing baseline and run `bun run persisted:cut` to append the current format. The PR check compares the retained baselines using the validator on the base revision.

To retire a stored format, add a new JSON decision under `contracts/persisted-retirements/`. Give it the exact shape `id`, the `reason` recorded under `retired` in the lock, and `evidence` that retained records, queues, and Workers no longer need that shape. The contract owner reviews the decision.
