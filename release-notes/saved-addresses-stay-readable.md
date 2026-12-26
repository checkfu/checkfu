# Lists show every saved agent, environment and automation, whatever address it holds

The rule that an address names a public host is asked of the address a request sends. Agents, environments, automations and drafts are listed and read with the address they hold, and an update that leaves the address out keeps it.

A request that sends a private address, such as a host ending in `.localdomain`, is refused with a 400 that names the field. Every outgoing call asks for a public host before it sends anything: a tool, poll or workflow step with a private address fails with a message, and the agent keeps its other tools. A turn whose model provider has a private `base_url` ends with a message that names the saved provider credential, and the workspace's other providers stay usable.

An agent's saved draft that cannot be read is not replaced: saving a draft over it is refused with a 409. An update without `target` changes the agent and removes that draft, so a new one can be saved. A PUT by key and `checkfu apply` remove it too when they update the agent.

The Dashboard exports a saved automation with the address it holds. `checkfu apply` asks for a public address before it sends such a file.

Config changes: none
