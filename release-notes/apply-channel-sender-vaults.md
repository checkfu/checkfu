# checkfu apply turns per-sender Vaults and connect links on or off in place

Changing `sender_vaults` or `connection_requests` in a Channel's project file now updates the Channel. It keeps its receiver URL, token, conversations and linked senders, instead of being revoked and created again.

A setting removed from the file is turned off. If you took one of these lines out of a file earlier and the Channel still has it on, the next `checkfu apply` shows it as a change and turns it off.

Config changes: none
