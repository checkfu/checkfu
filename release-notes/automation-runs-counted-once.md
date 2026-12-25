# Each Automation run is counted once

`started_count`, `skipped_count` and `workflow_usage` on an Automation count each ended run once, also when several runs end at the same moment or the end of a run is processed again. The steps of a cancelled run are counted too. `run_count` keeps counting runs as they begin.

This holds for runs that end after the upgrade. Totals recorded before stay as they are, and runs that end while the upgrade rolls out are counted as before.

Config changes: none.
