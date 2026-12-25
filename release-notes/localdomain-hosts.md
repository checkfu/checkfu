# Private `.localdomain` hosts are refused everywhere

Webhook destinations, MCP server addresses, credential token URLs and a workspace's outgoing requests now refuse a host ending in `.localdomain`, as they already did for `.local` and `.internal`. Model provider addresses and OAuth already refused it.

Breaking: a request that names such a host is refused, and so is a workspace's request to one. To let an environment reach it, add it to the environment's `allowed_hosts`.

Config changes: none
