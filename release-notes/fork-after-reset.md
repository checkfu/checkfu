# Preserve an empty context when forking or replaying a Session

After a reset without a summary, forking at that point or replaying the next turn could send earlier messages back to the model. Both now start from the cleared context. The Session history remains visible.

Config changes: none
