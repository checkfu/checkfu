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

When editing the contract collector, regenerate `contracts/baseline.json` with the candidate collector. In CI, the transition validator runs from the base revision, builds the candidate SDK, and runs both the base and candidate collectors in separate processes against the same candidate tree while verifying tracked files stay clean. The base collector checks public contract changes; the candidate collector checks measurement changes (new coverage, removed coverage, or revised fingerprints).

Add a decision file under `contracts/decisions/` for each nonempty comparison using the digests printed by CI. Review public contract changes first, then measurement changes, with runtime evidence for any observable behavior change. After rebasing, regenerate the baseline and update the decision digests.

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

## Persisted shapes

`Persisted.lock.json` holds one sha256 digest per stored shape. Run `bun run persisted:check` to compare them with the current schemas. When a shape changes, run `bun run persisted:cut` and commit the lock; each changed shape shows as one changed line. A view whose state changes must also bump its `version`, because its existing rows keep the old state. The static gate runs the persisted check for every candidate.
