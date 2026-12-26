# An automation step stops only its own message

An agent step in a session it reuses now stops only its own work. When its `timeout` passes, or its run is cancelled, it interrupts the turn that its message started. A message that still waits behind another turn is taken back instead, and that turn goes on.

A step whose message was taken back before the agent read it now ends with the error `workflow_agent_message_cancelled`. A step whose message was handed to the running turn reads that turn's answer.

A run that was already waiting when you updated does not know its message, so it stops only the turn it waits for. A message of such a run that has not started stays in the queue.

Config changes: none
