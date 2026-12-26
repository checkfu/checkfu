# A turn that was interrupted says so on its end event

`session.status_idle` has the field `interrupted: true` when an interrupt ended the turn: a `user.interrupt` event, or a message sent while the turn waited for an answer. Its `stop_reason` stays `end_turn`, so until now the event looked the same as after a reply. The event stream and the event list both send the field, also for turns that were interrupted before this release. Every other event leaves it out.

Config changes: none.
