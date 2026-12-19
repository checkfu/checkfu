# A chat message names the attachments the agent does not receive

A document, an image over 256 KiB or a second image sent in a chat channel used to be dropped silently. Now the message the agent receives ends with one line per such attachment, naming it with its type and size and saying why it was not delivered, for example `[Attachment not delivered: report.pdf, application/pdf, 1.5 MB. Only images reach the agent for now.]`. A message with only such an attachment now reaches the agent instead of being ignored. Delivered images behave as before.

Config changes: none.
