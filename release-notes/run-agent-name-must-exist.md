# `checkfu run --agent NAME` no longer creates an agent

A name that matches no agent used to create a new bare agent and run the prompt on it. It now exits 4 with "No agent is named NAME", and a name several agents share exits 2 listing their ids. Without `--agent`, `checkfu run` still reuses or creates the agent named `default`. Create named agents with `checkfu agents create` or `checkfu apply`.

Config changes: none
