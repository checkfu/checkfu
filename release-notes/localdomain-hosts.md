# Private `.localdomain` hosts are refused everywhere

Webhook destinations, MCP server addresses, credential token URLs and a workspace's outgoing requests now refuse a host ending in `.localdomain`, as they already did for `.local` and `.internal`. Model provider addresses and OAuth already refused it. To let an environment reach such a host, add it to the environment's `allowed_hosts`.

Config changes: none
