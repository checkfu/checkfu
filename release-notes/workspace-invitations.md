# Invite someone to a workspace

Run `checkfu workspaces:invites create --workspace-id ws_default --identifier casey --role viewer` with the root key. Share the returned `accept_url` privately with the intended recipient. Anyone holding that link can claim the role within 24 hours. Acceptance creates a member and shows their personal API key once. List pending invitations with `workspaces:invites list` or withdraw one with `workspaces:invites delete`.

Config changes: none.
