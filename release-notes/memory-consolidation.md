# An automation step folds an agent's sessions into its notes

A `consolidate` step reads what an agent's sessions said since the notes file last took them in, and has a model rewrite the file one chunk at a time. Each chunk is written together with how far each session was read, so a later run starts where the last one stopped and never sends an old transcript again. `max_cost_micro_usd` stops the step once a chunk brings its model spend to that amount. If someone edits the notes file while the step runs, the two edits are merged line by line. Edits that overlap go to the model once more, and if the file changes again during that merge, the step takes its `conflict` exit and keeps its place. Run the step on a schedule or start it by hand like any automation. Its model calls are metered and held to budgets like other model steps.

Config changes: none
