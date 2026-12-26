# What subagents use counts for a person

In `GET /v1/usage`, `actor` and `group_by=actor` now count what a subagent used for the person whose turn sent it the message. Until now it was under the `null` key. A message that someone sends to the subagent's Session themselves counts for the `actor` it names. Usage recorded before this release stays as it is.

Runs do not change: a subagent's run has `actor: null`, because no person wrote its message, and `GET /v1/runs?actor=` lists the runs a person started.

Config changes: none
