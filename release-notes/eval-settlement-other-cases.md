# Eval cases that finish before the last one leave nothing waiting

- When a case of an eval run finishes while others still run, its session now ends its part at once. Only the case that finishes last grades the run. The results of a run, its webhook and what it costs are as before.

Config changes: none.
