# The instructions of a Session lead when its Agent has no prompt

An Agent without a prompt still gets the Session's system messages and the description of its workspace. Models that accept system messages in the middle of a conversation got that text as an "updated section" of a prompt they had never seen, and newer Claude models read it only after the first message. It is now the prompt itself, at the start of the request, as other models already had it.

Nothing changes for an Agent with a prompt, or for one without a prompt that uses MCP servers: their fixed text leads and the Session's text follows.

Running Sessions of such Agents, on the models named above, are answered once without the provider's prompt cache for the conversation, with the first request after the update.

Config changes: none
