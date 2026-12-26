# Deleting a workspace also erases its saved provider keys and OAuth clients

Deleting a workspace also erases its saved provider keys and OAuth clients.

It also removes the workspace's incoming webhooks and their signing secrets.

For a workspace deleted on 0.0.9 or earlier, send `DELETE /v1/workspaces/{workspace_id}` again once the upgrade has reached every part of the server, at most a day later: it finishes what is left of the deletion.

Config changes: none.
