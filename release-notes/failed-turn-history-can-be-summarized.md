# A long Session goes on after a turn that failed with large tool results

When a turn's own tool results filled the model's context window, the Session summarized the conversation, the failed turn included. If that turn then failed, the summary was dropped and the earlier history came back as one piece that could not be summarized again. A few messages later every message failed because the conversation was too long.

The earlier history now comes back in parts that can be summarized, so the Session goes on. It comes back word for word, with images, tool calls and their results, and nothing of the failed turn is kept. Up to 1 MiB comes back; from a longer history the newest turns are kept, as before.

A Session that is already in this state recovers with the next message after a failed turn. Until then, resetting its context or switching it to a model with a larger context window also helps. After such a failure the next request is not answered from the provider's prompt cache.

A fork whose copy of the history was interrupted by an update of the server holds that history once.

For an agent without a prompt and without tools, the system messages of a Session lead the request again after a summary or a reset. Models that accept system messages in the middle of a conversation got them there instead, as a change to a prompt they had never seen.

Config changes: none
