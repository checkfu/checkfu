# Discard poll results from a replaced automation revision

Changing an automation while a poll is reading its next page no longer sends that page to the new workflow or moves its polling cursor. When an edit keeps a schedule, a tick that lost its place during the edit retries the same slot once the new revision is available.

Config changes: none
