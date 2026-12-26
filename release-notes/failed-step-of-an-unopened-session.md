# A run whose last session cannot open shows the failed step

When the last step of an automation is an agent step and its session cannot open, for example because the agent was archived, that step now ends with `exit` set to `error` and carries the run's error. The Dashboard links to it with **Show failed step**. Runs that already failed this way show it too.

A step's error text is stored up to 4,096 characters. A failed child run or parallel path with a long error takes the parent's `error` exit like any other.

Breaking: when an automation run ends on an agent step whose session cannot open, `exit` of that step is `"error"`, where it was `null`. Code that takes `null` for a step that still runs has to accept `"error"`. The run's `status` and `error` are as before.

Config changes: none
