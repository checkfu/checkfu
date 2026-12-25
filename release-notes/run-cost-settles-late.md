# A run's cost includes model requests that settle after the run ended

A model request can still be open when its turn ends, for example after an interrupt. Its cost arrived in `GET /v1/usage`, but the run kept the cost it had when it ended. `GET /v1/runs`, its groups, the Runs page and the comparison of an experiment's versions were then too low, and nothing said so.

The run now gets the new cost when the request settles. Runs that ended before this release keep the cost they have. So does a run whose session is deleted while a request is open: only the usage ledger gets that price.

Config changes: none
