# A request with the wrong method names the methods that work

`PATCH /v1/agents/{agent_id}` and other calls with a method the path does not have still answer 404 `route_not_found`. The message now ends with the methods the path takes, such as "This path takes GET, POST."

Config changes: none.
