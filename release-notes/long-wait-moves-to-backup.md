# A long wait moves the turn to its backup model

When a provider answers a model request with a `Retry-After` of more than ten seconds and the Agent names a backup model, the turn moves to the backup at once. Before, it waited up to five minutes, twice, before it moved. Without a backup left, a turn still waits up to five minutes.

Config changes: none
