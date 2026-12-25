# An interrupted sessions step reads its sessions again

A `sessions` step in an Automation remembers which sessions it has read. A run interrupted after the step had moved on, but before its result was stored, read from the new place when it was picked up again, so the sessions of the first read never reached the rest of the workflow or a later run. The step now reads from where it began.

Config changes: none
