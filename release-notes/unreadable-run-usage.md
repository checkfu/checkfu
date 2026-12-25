# A run that a release cannot read counts its steps

A run that fails with `graph_unusable` now adds the steps and tool calls it made before to the Automation's `workflow_usage`, once, as every other failed run does. A run that ran no step counts as one step. If someone had asked to cancel the run, it now ends as `cancelled`, not `failed`, and its steps are not counted.

Config changes: none
