# Waiting messages of different people no longer share a turn

Messages that wait for a turn are now grouped by `actor`: messages in a row from the same person share one turn, and the next person's message gets the turn after it. Messages that name no `actor` count as one sender. The order never changes. Before, all waiting messages became one turn that belonged to the first sender.

- The receipt's `turn` can be more than one ahead, and `GET /v1/sessions/{session_id}/runs` can list several queued runs.
- When a message from another person reaches an idle Session that still holds waiting messages, their turn starts first and the new message runs after it.
- A turn number is skipped when every message given to it is taken back. No run has that number.
- A steered message still joins the running turn and runs as that turn's person.

Messages already waiting at the upgrade run together once, as before.

Config changes: none.
