# A fork taken in the middle of a turn ends that turn in its log

A session forked at an event inside a running turn kept that turn's `session.status_running` as the last status event of its log with nothing after it, so a client following the log showed the fork working for ever while the session said idle and its run said stopped. The fork now ends the cut turn with a `session.status_idle` (stop reason `interrupted`), and its run reports the same stop reason. A fork with an `at_seq` past the source's last event now answers 400 instead of forking at the head.

Config changes: none
