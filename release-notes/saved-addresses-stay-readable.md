# Lists show every saved agent, environment and automation, whatever address it holds

The rule that an address names a public host is asked of the address a request sends. Agents, environments, automations and drafts already saved are listed and read with the address they hold, and an update that leaves the address out keeps it.

A request that sends a private address, such as a host ending in `.localdomain`, is refused with a 400 that names the field. A call to such an address is refused before anything is sent: the tool, poll or workflow step fails with a message, and the agent keeps its other tools. A self-hosted browser's address, a credential's `token_url` and a model provider's `base_url` follow the same rule at each call, and so does every page and redirect that `web_fetch`, `web_extract` and `web_screenshot` read.

Config changes: none
