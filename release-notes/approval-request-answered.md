# An answered approval request keeps the tool's name

When someone presses **Approve** or **Deny** in a chat, the message now says which tool the request was for, followed by the answer. Before, the whole message became `Approved.` or `Denied.`. On platforms whose messages cannot be edited, the new message with the answer names the tool in the same way. What the tool was called with is no longer in the message, as before; it is in the session.

A tool on an MCP server whose name has other characters than letters, digits, `_`, `-`, `.` and `/` is left out, so that the message says only the answer.

A press more than 24 hours after the message now says that the request expired, and that someone with access to the workspace can still approve or deny the call. It said that the request was already answered. This holds for seven days after the request was sent, or one day for a request sent before the upgrade. After that, or when its session was deleted, a press says that the request can no longer be answered.

Config changes: none
