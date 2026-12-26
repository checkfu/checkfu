# A command whose new memory cannot be saved removes none

After a bash command, the changed files under `/mnt/memory` are saved first, in every mounted store, and only then are the removed ones taken out of their stores. When a file or a whole store cannot be saved, the command removes no memory in any store, and its result names the memories that are still there. So a `mv` or a merge that the store refuses keeps its sources. A later command can remove them once its changes are saved.

A file whose name is not valid UTF-8 is now reported as not saved.

Config changes: none.
