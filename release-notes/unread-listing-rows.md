# Creating a resource no longer fails after it was saved

Files, Artifacts, Agents, Environments and Memory Stores are listed from their own records. Each change also wrote a row to an index that no list reads, and when that write failed the request answered an error although the change was saved. The row is no longer written.

Rows already stored are removed by the daily cleanup, a batch at a time. Lists answer the same as before, also while an update is under way.

Config changes: none
