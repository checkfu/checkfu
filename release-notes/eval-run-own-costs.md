# The cost of an eval run

The cost of an eval run counts the usage of its own cases' sessions, however many other sessions the workspace has. This holds for a run, a set's run list and a comparison, also for runs that completed before this release.

A case whose run used a model has `cost_micro_usd: null` while the workspace's usage holds no request of it, where it had 0. The case counts in `unpriced_requests`, so the run's total says that it is not whole.

Config changes: none
