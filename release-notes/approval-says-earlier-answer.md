# A second answer to an approval learns the first one

When someone presses **Approve** or **Deny** in a chat for a call that was answered in the Dashboard or through the API, the message now says `This request was already approved.` or `This request was already denied.`

While the turn still runs or waits for other calls, a second `user.tool_confirmation` for an answered call gets a `409` whose message says `was already approved` or `was already denied`. The CLI and the MCP server show the same text. Once the turn has ended, the `409` says as before that the call does not wait for an answer.

Config changes: none.
