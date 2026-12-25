# MCP search and the API reference say what an endpoint is for

The descriptions of about thirty endpoints now begin with what a person wants to do, such as "Notify your server when something happens" for creating a webhook and "runs an agent on a schedule" for creating an Automation. The API reference, the CLI help and the SDK comments show the same texts.

MCP `search` finds these endpoints for a request in plain words. A word of a request now matches a whole word of a description, where it also matched letters inside another word.

Config changes: none.
