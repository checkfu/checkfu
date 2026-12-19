# A command keeps its output when its memory changes cannot be saved

When a bash command changes files under `/mnt/memory` and the changes cannot be saved, the tool result now keeps what the command printed, with the reason after it. Before, the reason replaced the output. The reasons also say what happened:

- An archived store: "The memory store tmp-ms was archived, so changes to it are not saved."
- A file another writer changed since the session read it: "… was changed by someone else after this session read it, so this change was not saved. Read it again."
- A file another writer created since the session read it: "… was created by someone else …"

Before, these said "is read-only" and "changed while it was being moved".

Config changes: none.
