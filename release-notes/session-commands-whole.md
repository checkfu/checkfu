# A session command is stored whole

A command sent to a session is now stored completely or not at all, also when the session's object restarts while it is being stored. Sending it again then gives the same result as sending it once.

- A message is stored together with the spend limit, output schema, verify step and replayed calls it asks for, so its run always has them.
- The first messages of a new session are stored together with the start of the turn that reads them. If another message gets the first turn before they are sent again, they get a later turn, and each turn runs for the person who sent its messages.
- A system message is added to the session's context once, however often it is sent with the same event ID.
- Archiving a session ends its running turn, stores its closing events and schedules its clean-up in one step.

Config changes: none.
