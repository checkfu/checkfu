# MCP refuses a query parameter that an endpoint does not take

Over MCP, a call with a query parameter its endpoint does not declare is refused, the answer shows the parameters the endpoint takes, and no call of the request is sent. Listing Agents with `model` in the query used to answer `200` with every Agent.

`execute_read` takes a call without `method` as a `GET`. Any other method is still refused.

Config changes: none.
