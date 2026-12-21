# Reduce idle runner traffic and retry result delivery

Self-hosted runners send heartbeats only for active work, back off after failed lease requests and retry temporary errors reporting completed work. A retry sends the same result without executing the command again.

Config changes: none.
