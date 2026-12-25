# Claude through a gateway or proxy gets no thinking from finished turns

A request to a model whose id contains `claude` carries the thinking of the turn in progress only, on every route except direct Anthropic and OpenRouter's named Claude models. That covers Cloudflare AI Gateway, OpenRouter's `~anthropic/…-latest` names and your own Anthropic-format proxies. A message sent into a running turn belongs to that turn. Messages, tool calls and tool results are sent as before. The first request of a turn writes the turn before it to the prompt cache once more, without its thinking, and reads everything earlier from the cache.

Config changes: none.
