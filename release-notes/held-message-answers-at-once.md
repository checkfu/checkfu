# A message held by a spend stop answers at once

A message sent with `wait: true` while another run is going no longer waits out its whole time when that run stops at a spend limit. It returns at once as `queued`, and its new `held_by` field gives the stop reason of the run before it. Raise the limit and send another message to start it. A refusal holds waiting messages the same way, and the answer also comes at once when messages of another sender wait before yours.

Config changes: none.
