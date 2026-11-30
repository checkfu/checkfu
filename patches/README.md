# Dependency patches

## Domain verification

The frozen dependency install applies this patch to the pinned build of `@alchemy.run/domain`. It enables the existing solver feasibility check at the start of aggregate and model exploration, as used by `Prove`. The solver can discard branches it proves unreachable and retains branches whose feasibility is unknown. The verification assertions, exploration bounds and fault obligations are unchanged.

The patch also models the shared path-segment check as a nonempty string that excludes slash, backslash, and the two dot segments. Other patterns remain explicitly unread in the proof report. The runtime codec is unchanged.

It also adds an opt-in `shard: { index, count }` option to `Verify.report`, `Verify.model` and `Explore.report` for a model. Every shard runs each sequence shorter than the depth. Of the moves that bring a sequence to the full depth, taken in search order, a shard runs those whose position modulo `count` equals `index`. Together the shards with indexes 0 to `count - 1` run each sequence once. The report records how many such moves there were and how many the shard ran. Without the option the search is unchanged. CI splits the Session replay this way, and the `domain` job merges the parts.

Remove the patch and its manifest and lockfile entries when the pinned build supports all three capabilities. Update the dependency patch guard in the setup action at the same time.
