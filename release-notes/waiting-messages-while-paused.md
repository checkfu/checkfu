# Waiting messages stay waiting while a workspace is paused

While a workspace is paused, messages that wait in a session stay waiting and run after it is resumed. This holds for a message queued behind a turn, a scheduled message that came due, a message found after a restart, and word that a background process ended. In a workspace that is being deleted they start no turn.

In a workspace that already runs `max_running_sessions` sessions, scheduled messages, messages found after a restart and ended processes wait for a free slot. Each session looks for one every 30 seconds. Sessions in the admission queue go first, and another session may take a free slot, so in a full workspace a waiting turn can start later. No message is dropped for waiting this way.

Config changes: none.
