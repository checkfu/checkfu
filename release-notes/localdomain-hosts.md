# Private `.localdomain` hosts are refused everywhere

Webhook destinations, MCP server addresses, credential token URLs and a workspace's outgoing requests now refuse a host ending in `.localdomain`, as they already did for `.local` and `.internal`. Model provider addresses and OAuth already refused it.

Breaking: a request that names such a host is refused, and so is a workspace's request to one. An environment with `limited` networking that lists the host in `allowed_hosts` still reaches it. To let an `unrestricted` environment reach it, change its networking to `limited` and list the host there. The environment then reaches only what its `limited` networking allows, so list every other host it needs too. A runner started with `--allowed-hosts` needs the host in that list as well.

Config changes: none
