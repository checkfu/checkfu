# A steered message that comes too late keeps its place in front

A message handed to the running turn, with `POST /v1/sessions/{session_id}/inputs/{input_id}/steer` or `while_running: "steer"`, waits for a later turn when that turn could no longer read it or ended without an answer. It now goes ahead of the messages that already wait, when the next waiting turn is its own sender's: it joins that turn and is read first. Several such messages keep the order they came in. Before, they went behind the waiting messages.

When the next waiting turn is another person's, or several people steered the turn, the steered messages wait after the others, as before, so nobody's message overtakes another person's. `user.message_requeued` names the turn in both cases.

Config changes: none.
