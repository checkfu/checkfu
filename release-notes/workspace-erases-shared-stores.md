# Deleting a workspace also erases its provider keys, OAuth clients and incoming webhooks

Deleting a workspace also erases its saved provider keys and OAuth clients, its incoming webhooks with their signing secrets, and the deliveries of its webhooks.

For each incoming webhook or event subscription that Checkfu registered at a service, it asks the service once to remove it. When the service does not answer or the credential no longer works, the deletion goes on, and the server's log names the id. Such a registration stays at the service until you remove it there. What it still sends is refused.

Only the ids of deleted incoming webhooks stay, so a late request or a late creation is refused.

Config changes: none.
