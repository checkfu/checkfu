# Deleting a workspace erases its channels

`DELETE /v1/workspaces/{workspace_id}` erases the workspace's inbound channels: their settings and sealed secrets, linked accounts and pairing codes, conversations and events. Channels revoked from this version on are erased too. The deletion is finished only when every channel has confirmed, and a message sent to a channel's old address is refused.

Before it erases a channel, Checkfu asks the chat service once to stop delivering to it, as revoking a channel does. That covers a webhook or subscription Checkfu registered there. An app or bot you set up at the service stays, and you remove it there.

Config changes: none
