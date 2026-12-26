# The agent knows what a repository's checkout lacks

In every turn, the agent is told when a mounted repository has submodules that are not checked out, keeps files in Git LFS while `git-lfs` is not installed, or has no folder that `sparse_paths` names. The note goes away once the submodules, `git-lfs` or the folder are there.

Config changes: none
