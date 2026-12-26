# An automation step leaves other people's turns alone

You can write into the session of an automation's agent step while the run goes on. The step now ends only its own work there. When its `timeout` passes or its run is cancelled, it takes its own waiting message back, and the turn of another person goes on.

A step whose message was taken back before the agent read it ends with the error `workflow_agent_message_cancelled`. A step whose turn is over also ends while another person's next turn runs.

A `batch` item always gets its own turn, also when another person's queued message took the first turn of the item's session.

Config changes: none
