# Refuse a duplicate agent name when creating an agent

Pass `if_name_exists: "fail"` to `POST /v1/agents` or use `checkfu agents create --if-name-exists fail` to get a 409 with code `agent_name_taken` if an active agent in the workspace already has that name. The check ignores case and surrounding whitespace. By default, names can still repeat.

Config changes: none
