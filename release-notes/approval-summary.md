# An approval request says what the call will do

An `agent.mcp_tool_use` event that waits for a confirmation now carries `approval_summary`, one line of at most 200 characters for the person who approves it. Built-in tools say what they will do: `bash` gives its command, `write` gives the path and size, `edit` gives the path and number of changes, `delete` gives the path, and `send_channel_message` gives where it posts and the first line. Any other tool, or a built-in whose input lacks a field the summary needs, shows its input. In chat, the Approve and Deny buttons and the text notice show the same line under the request.

Config changes: none
