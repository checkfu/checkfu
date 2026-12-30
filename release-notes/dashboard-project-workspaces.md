# Dashboard project downloads remember their workspace

Agent and Automation exports from the Dashboard now include the workspace reported by the API. Before applying a downloaded project, upgrade to a Checkfu CLI that supports version 3 lockfiles. Connect it to the same API and workspace and run `checkfu apply . --dry-run` in the unzipped folder.

Older servers that omit the workspace ID still produce version 1 lockfiles. Check the target workspace yourself before applying those projects.

Config changes: none
