# Create or update an agent by your own key

`PUT /v1/agents/by-key/{key}` makes the workspace's agent with that key what the body says, and `GET` on the same path reads it. A deploy can send the same request every time: the first call creates the agent, a changed body saves a new version, and an unchanged one writes nothing. Two calls at once leave one agent. Before, an application had to create the agent once, store its ID and handle two deploys starting together.

A field the body leaves out goes back to its default, except the model's provider credential, which is kept while the provider is the same. Once the key's agent is archived, the next `PUT` creates another with a new ID.

`GET /v1/capabilities` lists `agent_keys` on servers that have this.

Config changes: none.
