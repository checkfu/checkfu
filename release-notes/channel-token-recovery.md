# Recover managed channel credentials after a failed request

The CLI checks whether a channel was created when the reply is lost. Project cleanup keeps the channel in the lock file until removal of its managed credential is confirmed.

Config changes: none
