# A document sent in chat is mounted for the session

A file sent in a chat channel, other than the one image delivered inline, is now kept as a File and mounted under `/mnt/session/uploads/<its name>`, and the message the agent receives says where, for example `[Attachment: /mnt/session/uploads/report.pdf, application/pdf, 1.5 MB]`. Up to 8 files per message, each up to 16 MiB; a larger file, or one past the eighth, is still named in the message with the reason it was not delivered. Images within the inline limit behave as before.

Config changes: none.
