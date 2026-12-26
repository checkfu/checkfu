# A save goes to the store the files came from

The files in `/mnt/memory/<name>` are saved to the memory store they came from, also when that store was renamed or the session moved to another Agent version.

- When the session no longer has that store, its unsaved changes are saved nowhere. The next command's result says so, and names the folder below `/mnt/unsaved-memory` that holds the text until the machine stops.
- A session's changed memory stores are in its machine at the next command, also right after the change.

Config changes: none.
