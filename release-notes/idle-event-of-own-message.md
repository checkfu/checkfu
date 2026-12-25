# An Automation does not start from the turn its own message started

When a workflow's message starts a turn in a session, the `session.status_idled` or `session.status_terminated` event of that turn counts as that Automation's work. The Automation does not start from it, also without `dedupe`. Other Automations still start, and `trigger.body.automation_id` then names the Automation that sent the message. A turn that a person's message starts works as before, and so does archiving a session.

Breaking: An Automation on `session.status_idled` that sends a message to the same session no longer starts again when the turn of that message ends. To send several messages, use several `message` steps in one run.

Config changes: none.
