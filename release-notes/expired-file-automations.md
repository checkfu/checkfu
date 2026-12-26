# An expired File starts its Automations after a failed try

When a File reaches the end of its lifetime, `file.deleted` goes to webhooks and to Automations. If handing it to the Automations failed, the event was logged and lost. It is now sent again under the same event ID, with growing pauses, for about a day. An Automation that already started for it does not start again.

The File itself is deleted at the first try, as before.

Config changes: none
