# The agent knows what a repository's checkout lacks

When Checkfu clones a repository, the agent is told if it was cloned without its submodules, if its Git LFS files are pointers because `git-lfs` is not installed, or if a folder in `sparse_paths` does not exist. A repository with none of these adds nothing to the agent's context. Clones that are already there are left as they are.

Config changes: none
