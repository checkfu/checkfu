# An expired File starts its Automations even when the first hand-over fails

When a File reaches the end of its lifetime, its `file.deleted` event starts the Automations that wait for it, even when the first hand-over fails. The event is sent again under the same event ID, with growing pauses, for about 23 hours. An Automation that already started for it does not start again.

The File itself is deleted at the first try.

Config changes: none
