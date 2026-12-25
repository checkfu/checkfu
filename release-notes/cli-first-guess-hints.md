# The CLI says what to type after three common first guesses

- `checkfu login https://...` points to `checkfu --base-url https://... login`.
- `delete` on a resource that can only be archived, such as `checkfu agents delete`, points to `archive`.
- Plain text for a flag that takes an object, such as `--schedule "0 9 * * *"`, says that the flag takes JSON, YAML or `@file`, and which `--help` shows its shape.

Config changes: none
