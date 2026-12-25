# Answer approvals and questions in `checkfu sessions connect`

`checkfu sessions connect` now takes `/allow`, `/deny [REASON]` and `/answer TEXT` in a terminal, so a waiting tool call no longer needs a second command. Each prints which call it answered. When several calls wait, or the waiting call changed since your last line, the command needs the call's id and answers nothing without it. Piped input is unchanged: every line is sent as a message.

Config changes: none.
