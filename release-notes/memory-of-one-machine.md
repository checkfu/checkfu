# A replaced machine changes no memories

When a Session's machine is replaced while the Session is in use, the files under `/mnt/memory` that the new machine does not have yet no longer count as removed, and the first command that starts after it finds the memory folders in place.

Config changes: none
