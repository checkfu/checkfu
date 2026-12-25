# The budget forecast no longer counts days before the first use

The answer to a budget change with `dry_run: true` always divided the use of the last seven days by seven. For an agent, session or workspace that was first used yesterday, `daily_average_units` was far too low and `reaches_limit_at` far too late.

The average now covers the UTC days since the first use, today included, and at most seven. Where the first use is seven or more days ago, nothing changes.

Config changes: none
