# Experiments in incoming channels

A new conversation in a channel takes part in the running experiment of its Agent, like a new Session: the choice follows the sender, and its runs count in the comparison. An open conversation keeps its version until the experiment is promoted or discarded, then follows as `agent_updates` says. A channel test is not part of the experiment.

A subagent listed without a version, and an Automation or batch saved without one, take the baseline while the experiment runs. An Agent or Automation saved then stays on the baseline after a promote, until you save it again with the new version.

Config changes: none
