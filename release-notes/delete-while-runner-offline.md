# A delete no longer waits for the machine

When a deleted Session's machine cannot be reached, for example because its `self_hosted` runner is offline, the images in its messages, its saved workspace and its long events are deleted all the same. The delete keeps trying to remove the machine until that works. Until then the container on the runner's own disk still holds the Session's files.

Config changes: none.
