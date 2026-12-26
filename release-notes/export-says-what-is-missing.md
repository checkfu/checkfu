# Export says what the files leave out

`checkfu export` now names on `stderr`:

- Memory Stores, which are written without their memories, and Vaults, which are written without their credentials, with the command that adds them in another workspace.
- Paused Automations, which another workspace creates active.
- Files that hold values of environment variables in plain text, with the names of the variables. Check them before you commit, and keep secrets in a Vault.

The files themselves are the same as before.

Config changes: none
