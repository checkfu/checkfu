# Deliver an earlier artifact notification before saving the next version

When a notification for an artifact created or updated through the API fails, a later workflow or session save retries it first. The retry keeps the original event ID and time. If delivery still fails, the previous version stays current and you can retry the save.

Config changes: none
