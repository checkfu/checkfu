# A session goes on after an upgrade that cut off a late message

A session could stop going on after the server was updated: its next message, or a fork of it, never finished. This happened when the update stopped the server while the model was answering a message that had reached a failed turn too late. Such a session now goes on, and the failed turn stays out of what the model sees, in the next turn and in a fork.

Config changes: none
