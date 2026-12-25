# A person removed from a channel gets no answer to a waiting message

A channel checks a message's sender again when its turn comes. When you take someone off the listed `senders` or delete their channel identity, a message of theirs that still waits starts nothing, and the event log shows it as `ignored` with `sender_not_admitted`. Before, a listed channel still answered it, and a linked channel dropped it without a line in the log. A turn that already runs still answers.

Config changes: none
