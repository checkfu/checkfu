# Agent edits keep the saved versions of Skills and subagents

Editing an Agent with `checkfu apply` now keeps the saved versions of Skills and
subagents listed by ID when you omit their versions. Previously, adding a Skill
or changing the concurrency limit could also upgrade an existing dependency.
The dry run shows which versions stay. Set a version explicitly to change it.

Config changes: none
