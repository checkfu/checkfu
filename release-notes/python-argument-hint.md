# The Python client says where an argument belongs

`client.sessions.create(agent="agent_123")` failed with "_request() got an unexpected keyword argument". It now raises `TypeError` with "Pass agent in body={"agent": ...}", or names `params` for a read. A request given without `body=` says so too, and an invalid path value is named with its value, so an empty ID is easy to see.

Config changes: none.
