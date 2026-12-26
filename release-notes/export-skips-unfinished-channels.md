# One channel no longer stops `checkfu export`

`checkfu export` now leaves out a channel whose setup is not finished, or that a project file cannot describe, such as a custom channel. It names the channel on stderr. Before, one such channel stopped the whole export.

A channel that is left out is not in `checkfu-lock.json`, so `checkfu apply` does not change it.

Config changes: none
