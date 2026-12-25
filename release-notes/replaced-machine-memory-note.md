# A replaced machine is named as the reason that memory changes may be missing

When a session's machine was replaced, the next command result could say "What changed in /mnt/memory since the last command could not be read." It now says that the machine was replaced and that any change made in `/mnt/memory` after the last save went with it.

Config changes: none
