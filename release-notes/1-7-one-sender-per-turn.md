# Waiting messages of different people no longer share a turn

Messages that wait for a turn are now grouped by `actor`: messages in a row from the same person share one turn, and the next person's message gets the turn after it. Messages that name no `actor` count as one sender. Turns keep the order in which the messages came. One exception: a steered message that its turn could no longer read goes first when the next waiting turn is the same person's. Before, all waiting messages became one turn that belonged to the first sender.

- The receipt's `turn` can be more than one ahead, and `GET /v1/sessions/{session_id}/runs` can list several queued runs.
- When a message from another person reaches an idle Session that still holds waiting messages, their turn starts first and the new message runs after it.
- A turn number is skipped when every message given to it is taken back. No run has that number.
- A message sent with an API key and `while_running: "steer"` joins the running turn and runs as that turn's person. One sent with a session token or from a chat channel joins only a turn of its own person.

Messages already waiting at the upgrade run together once, as before.

Breaking: messages that wait for a turn and name different people in `actor` no longer share one turn; each change of sender starts another. An app that sends `actor` can get more turns, and more replies, than on 0.0.9. Read the turn of a message from the receipt's `turn`, and do not assume that it is the next one or that one reply answers every waiting message.

Config changes: none.
