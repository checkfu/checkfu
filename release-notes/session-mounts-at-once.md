# Every change to a Session's files is kept when several are made at once

Files added to or removed from a Session at the same moment, by API or by a Channel message with attachments, are now all applied. Two messages that bring a file with the same name both get theirs mounted, the second under a directory of its own. The new version an agent's `save_artifact` mounts while files are being added is kept too.

Config changes: none
