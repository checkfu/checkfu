# A self-hosted runner stops cleanly when a machine is already being removed

When Docker is already removing one of a runner's machines, or has removed it, `checkfu runner` waits until it is gone and goes on, so Ctrl-C at that moment ends with exit code 0 and no error.

Config changes: none.
