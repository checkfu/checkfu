# An Environment that an Automation uses cannot be deleted

`DELETE /v1/environments/{environment_id}` is refused while an Automation that is not archived uses the Environment, directly or in a workflow step. The answer is `409` with the code `automation_dependency_in_use`, and `automation_id` names the Automation. Erasing a whole Workspace works as before.

Breaking: `DELETE /v1/environments/{environment_id}` answers 409 while an Automation that is not archived uses the Environment. It used to succeed, and the next run of the Automation then failed. Archive the Automation or move it to another Environment first, then delete again. A paused Automation counts as using it.

Config changes: none.
