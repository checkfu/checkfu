# API and CLI help say what a budget's number means and where failed runs are

- The help of a budget's `hard_limit` says that `total_spend_micro_usd` counts millionths of a US dollar: 5000000 is 5 dollars.
- The `status` filter of Automation runs says that a run that only opens a session stays `started` when its turn fails, and that `outcome=failed` finds it.
- The texts of `files create-link` and `artifacts create-link` begin with what the command does.

Config changes: none
