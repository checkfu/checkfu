# An Automation no longer starts on the end of its own turn

An Automation that sends a message to a Session and starts on `session.status_terminated` no longer starts on the end of its own turn. When a turn ended the Session, the repeated send of the event did not name that turn, so it looked like nobody's work. Archiving a Session starts such an Automation as before.

Config changes: none
