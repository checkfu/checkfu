# A session whose creation was cut off no longer stays in storage

If the server stopped while it was creating a session, before the session was listed, the session's title and settings could stay in storage where no request could reach them. The session now erases itself a few seconds later. Sending the same create request again works as before.

Config changes: none.
