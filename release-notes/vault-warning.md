# The Dashboard says what losing a vault breaks

Before you archive or delete a vault, or one credential in it, the Dashboard names the automations that use the vault, links the first five and says that their runs will fail. It also says that sessions lose the secrets. The action itself is never held up, so a leaked secret can still be erased at once.

An automation that paused because its vault is archived or deleted now names that vault and opens the form where you choose another one or remove it.

Config changes: none
