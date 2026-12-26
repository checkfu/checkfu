# The Models page leaves out default models a server does not offer

The Dashboard's Models page asks `GET /v1/capabilities` before it shows "Default models". When the server does not list `workspace_models`, the page shows the provider keys only. A server that lists the name, and one whose list cannot be read, show the section as before.

Config changes: none
