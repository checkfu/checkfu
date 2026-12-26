# One channel no longer stops `checkfu export`

`checkfu export` now leaves out a channel whose setup is not finished, or that a project file cannot describe, such as a custom channel. It names the channel on stderr, with the Agent and Environment it uses. Before, one such channel stopped the whole export.

A channel that is left out is not in `checkfu-lock.json`, so `checkfu apply` does not change it. `checkfu apply --prune` does not see that it uses its Agent and Environment either: keep their files as long as you need the channel.

Config changes: none
