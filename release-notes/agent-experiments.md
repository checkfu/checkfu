# Try a draft on a share of new sessions

Save a draft, then run `checkfu agents change-experiment --agent-id ID --type plan --share 10` to prepare a 10% split. Read `checkfu agents experiment --agent-id ID` for the confirmation token. Pass that token with `--confirmation` and `--type apply` to start. Read again before each change. A changed draft requires a new plan.

Applying publishes the candidate and starts the split together. Unpinned session creates use the first initial message’s actor for stable routing, or the session ID when no actor is given. Pinned sessions bypass the split. Existing sessions keep their version. Only one plan or split may be active per agent.

Use `promote` to keep the candidate, `discard` to cancel a plan or restore the baseline during a split, and `undo` to restore the baseline after promotion while the candidate remains current. Restoration adds a new version. Use `--experiment-id` to read earlier results.

Results cover retained runs of assigned sessions, including later turns. They show completion and failure counts, duration percentiles, priced spend, unpriced requests and goal rates. The 95% Wilson intervals describe individual run rates. Repeated turns from the same person can be correlated.

Config changes: none.
