# MCP search says what each endpoint takes

The MCP `search` tool now returns the query parameters and JSON body of each endpoint, written as TypeScript types. Before, it returned only a name, path and description, and a model had to guess the fields and learn them from errors. A long body is cut short in a list and shown whole when you search for the endpoint's name.

`path_prefix` now also accepts a path with a resource ID, such as `/v1/sessions/sess_1`, and one without `/v1`. A call to a tool that does not exist names the tools there are, and a path with a slash at the end says to remove it.

Config changes: none.
