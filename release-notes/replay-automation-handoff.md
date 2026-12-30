# Recover automation handoff after a file or artifact write

If Checkfu accepts a webhook but cannot hand the same event to Automations, retry the original keyed file upload, multipart completion, keyed artifact creation or version request. The retry keeps the original event ID and time. Webhooks that already received the event do not receive it again.

Config changes: none
