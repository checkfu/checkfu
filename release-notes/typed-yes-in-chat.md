# A chat approval says that a typed "yes" cancels it

When an Agent asks for approval in a chat channel, the request now says: `A message to me here, even "yes", cancels this request.` A message always ended a waiting turn, and its calls never run, but the chat did not say so. Press **Approve** or **Deny**, or answer with a `user.tool_confirmation` event. A press of a button after the request was cancelled or timed out now answers `This request ended before anyone answered it. The call did not run.` It used to say the request was already answered.

The descriptions of `runWithLocalTools` and `run_with_local_tools` say the same about a prompt.

Config changes: none.
