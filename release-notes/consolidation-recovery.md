# Keep the consolidation budget across interruptions

When an Automation resumes after writing notes, the consolidation step remembers the Sessions it read, the chunks it wrote and the model usage it paid for. If it cannot confirm a paid request, it stops before sending another one.

A message that cannot fit alongside the notes now stays unread and reports an error. If the notes are taking up the space, shorten them and run the Automation again to include the whole message.

Config changes: none
