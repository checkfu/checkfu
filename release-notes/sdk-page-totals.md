# Lists keep their totals in the TypeScript SDK

A page from the Promise client now holds everything the list answers, not only `data` and the cursors: `totals`, `groups` and the machine, agent and storage usage on `client.usage.list()`, `groups` on `client.runs.list()`, and the summary of a batch step's items. `getNextPage()` and `iterPages()` return pages of the same shape.

Config changes: none
