# Keep count of an agent step's attempts when a workflow run is interrupted

When an agent step has criteria, a reply that does not meet them is sent back for a revision, up to `max_attempts` times. If the run was interrupted during a revision, as a long one could be, the count started again and the agent could be asked for more revisions than allowed. The run now keeps the attempts made so far and goes on from them.

Config changes: none
