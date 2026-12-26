# apply --prune says what to do with an Automation that uses a memory store

`checkfu apply --prune` does not archive a memory store whose file you removed, and prints the command for it. It now also says to change or archive an Automation that still uses the store first.

Config changes: none
