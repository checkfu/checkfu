# A saved change is answered as saved

- When the event about a change could not be sent to webhooks, the request answered a 500 although the change was saved: for agents, environments, vaults and their credentials, memory stores, deleted Files and Artifacts, forked Sessions and restored workspaces. A Session's turn could end as failed for the same reason. These requests now answer as saved, and the turn goes on.
- The event itself is not sent again: webhooks that had not received it do not get it, and Automations that wait for it may not start. The API Worker's log has a warning `Event not published` with the event's type, resource and workspace. The change is in the resource itself.
- Creating a File, an Artifact or a version still answers an error when its event cannot be sent.
- Sending a test event or a delivery again to a webhook whose queue is full says that the queue is full.

Breaking: that full queue answers 429, where it answered 503 "Webhook delivery storage is unavailable". A script that tests for the 503 has to test for the 429 too.

Config changes: none
