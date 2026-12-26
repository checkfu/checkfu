# Child runs belong to the chain of Automations that started them

A chain of Automations that start each other through platform events ends after three runs, and an Automation does not start twice in one chain. A run that a workflow starts with a `run` step, a parallel branch or an `each` step now belongs to its parent's chain, so both rules also hold for the events of that run.

Breaking: an Automation no longer starts from an event of a run that a workflow started with a `run` step, a parallel branch or an `each` step, when it is already part of that chain of Automations or the chain has reached its three runs. If you rely on such a start, start that Automation on a schedule or with a request to the API instead.

Config changes: none.
