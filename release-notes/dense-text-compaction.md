# Conversations in dense text go on when the window fills

A conversation is summarized in time also when its text takes many tokens for its length, such as Chinese or Japanese. The part kept word for word is measured by what the provider counts, so it stays within about 20,000 tokens. A session that already answers `prompt_too_long` goes on with your next messages. If it still refuses a very long one, send a short message first, reset its context with a summary, or switch it to a larger model.

Text that takes about as many tokens as estimated, or a provider that reports no token counts, keeps the same part as before. Text that takes a few more tokens, such as source code, keeps a slightly shorter part.

Config changes: none
