# A prefix credential's check asks which MCP server to check

On a vault's page, a credential scoped to URL prefixes, such as a REST API base URL, now offers **Check an MCP server** instead of **Check connection**. The check no longer starts by listing tools at the prefix itself, which always failed for a REST API. The address field starts empty and explains that a REST API has no tools to list and is used through an OpenAPI toolset. A credential scoped to one MCP server works as before.

Config changes: none.
