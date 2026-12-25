# A run that a release cannot read counts its steps

A run that fails with `graph_unusable` now adds the steps and tool calls it made before to the Automation's `workflow_usage`, once, as every other failed run does.

Config changes: none
