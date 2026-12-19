# A blocking money budget stops every session it covers after a request of unknown price

A blocking budget remembered a request of unknown price only in the session that made it, so every new session, and every automation run, could still make one such request: a model with no price ran without limit under a "blocking" budget. Now the budget itself keeps the mark for its current window. Every later request it covers, in any session or automation run, stops with `budget_unavailable` until the budget's `hard_limit` is raised, it is paused, or it is archived, or its window ends. Token budgets need no price and are not affected.

Config changes: none
