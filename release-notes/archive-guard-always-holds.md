# An Agent or Environment that an Automation uses cannot be archived

Archiving an Agent or an Environment is refused while an Automation that is not archived uses it, directly or in a workflow step. The answer is `409` with the code `automation_dependency_in_use`, and `automation_id` names the Automation. Before, this held only when the request sent `version`. Archiving or erasing a whole Workspace works as before.

Breaking: `POST /v1/agents/{agent_id}/archive` and `POST /v1/environments/{environment_id}/archive` without `version` used to succeed while an Automation used the resource, and its next run then failed. They now answer `409`. Archive the Automation or move it to another Agent or Environment first, then archive again. A paused Automation counts as using it.

Config changes: none.
