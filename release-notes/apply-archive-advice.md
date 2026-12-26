# `checkfu apply` says what archiving a Vault or a Memory Store does

When the file of a Vault or a Memory Store is missing, `checkfu apply` tells you how to archive it. The message now adds that archiving a Vault erases its secrets, and that archiving a Memory Store makes it read-only and keeps new Sessions from mounting it.

Config changes: none
