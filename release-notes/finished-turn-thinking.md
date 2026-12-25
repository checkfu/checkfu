# Claude through a gateway or proxy gets no thinking from finished turns

Through Cloudflare AI Gateway, OpenRouter's `~anthropic/…-latest` names and your own Anthropic-format proxies, a request to a Claude model carries the thinking of the turn in progress only. Messages, tool calls and tool results are sent as before. Direct Anthropic and OpenRouter's other Claude models are unchanged.

Config changes: none.
