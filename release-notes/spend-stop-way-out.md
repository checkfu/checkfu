# The Dashboard and `checkfu run` say which spend limit stopped a turn

A Session's page names the limit that ended a turn, such as the budget of its workflow run, and the step that lets the work go on. The page of an Automation run says the same about its agent's first turn, with a link to the Automation when its run budget has to be raised.

`checkfu run`, and every command that waits for a run, says it on `stderr`, also after `budget_unavailable`.

Config changes: none.
