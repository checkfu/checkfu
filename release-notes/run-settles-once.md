# A run pauses its automation once, and keeps the outcome it ended with

When a run fails for a reason that will not go away, such as an archived agent, Checkfu pauses its automation. If finishing that run was cut partway, Checkfu finishes it again later, and an automation someone had turned back on in the meantime was paused again. A run now pauses its automation at most once.

A cancel that arrives as a run ends no longer replaces the run's outcome or sends a second event. The request returns 409, as it does for any run that has ended.

Config changes: none.
