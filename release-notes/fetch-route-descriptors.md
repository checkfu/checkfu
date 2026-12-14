# The fetch client takes an operation's route instead of its name

`@checkfu/sdk/fetch` now exports one route per operation, such as `agentsRetrieve`. Pass it to the client from `createFetchClient()`, or to `operationUrl`, where the operation's id string went before: `request(agentsRetrieve, { path: { agent_id } })`. A bundle carries only the routes it imports.

Config changes: none
