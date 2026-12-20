# Group model usage by actor

Use `GET /v1/usage?group_by=actor` or `checkfu usage list --group-by actor` to see requests, tokens and cost by the person named on each turn's opening message. Requests without a recorded actor, including older usage, share the null group.

Tool confirmation receipts and events include the actor when the answer names one. A session can have multiple actors, so `GET /v1/sessions` rejects the unsupported actor filter. Use `GET /v1/runs?actor=user_42` to find a person's runs.

Config changes: none.
