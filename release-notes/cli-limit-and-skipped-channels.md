# `checkfu run` names the limit that stopped a turn, and one channel no longer stops an export

When a budget or a spend limit ends a turn, `checkfu run`, `checkfu runs create` and `checkfu sessions wait` now say which one it was, for example `The workspace budget "Team month" (budget_…) ended it: its hard limit was reached. An admin can raise its limit or pause it.` Before, they named another command to run for that. The exit code is unchanged.

`checkfu export` now leaves out a channel whose setup is not finished, or that a project file cannot describe, and names it on stderr. Before, one such channel stopped the whole export. Channels that are left out are not in `checkfu-lock.json` either, so `checkfu apply` does not touch them.

Config changes: none
