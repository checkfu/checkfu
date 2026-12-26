# Deleting a workspace also erases its saved provider keys and OAuth clients

Deleting a workspace also erases its saved provider keys and OAuth clients.

It also removes the workspace's incoming webhooks and their signing secrets.

Sending `DELETE /v1/workspaces/{workspace_id}` again finishes a deletion made on 0.0.9 or earlier.

Config changes: none.
