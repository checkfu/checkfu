# A run whose last session cannot open shows the failed step

When the last step of an automation is an agent step and its session cannot open, for example because the agent was archived, that step now ends with `exit` set to `error` and carries the run's error. The Dashboard links to it with **Show failed step**. Runs that already failed this way show it too.

Config changes: none
