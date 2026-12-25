# Deleting a workspace again restarts a deletion that is stuck

Sending `DELETE /v1/workspaces/{workspace_id}` again now restarts a deletion that is waiting to retry. After repeated failures a deletion retries once an hour, and a second delete did not change that.

Config changes: none
