# Report a stopped queue even when another message is ahead

Piped sessions connect now reports when an earlier turn halted the queue before your turn could start. It checks for progress before failing, so a resumed queue can continue.

Config changes: none
