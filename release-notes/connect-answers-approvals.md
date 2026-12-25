# Answer approvals and questions in `checkfu sessions connect`

`checkfu sessions connect` now takes `/allow`, `/deny [REASON]` and `/answer TEXT` in a terminal, so a waiting tool call no longer needs a second command. Each prints which call it answered. When several calls wait, or the waiting call changed since your last line, the command needs the call's id and answers nothing without it. Piped input is unchanged: every line is sent as a message.

Arguments longer than 2,000 characters are cut on screen. `/allow` works for such a call only after `/show` has printed all of it. A call whose log holds only part of its arguments cannot be allowed from the terminal. `/deny` always works.

Breaking: in a terminal, a line that starts with `/allow`, `/deny`, `/answer` or `/show` is a command and is no longer sent as a message. To send such a text, pipe it: `echo "/allow it" | checkfu sessions connect "$SESSION_ID"`.

Config changes: none.
