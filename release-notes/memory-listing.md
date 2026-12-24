# Listing a large memory store no longer reads its content

The agent's memory listing, and saving a memory at a new path, now read only the paths and sizes of the store. Before, both moved the content of every memory between Workers and then dropped it, up to 1,000 memories of 100,000 bytes, which is more than one call can carry. A store near its limits could not be listed or added to.

Config changes: none
