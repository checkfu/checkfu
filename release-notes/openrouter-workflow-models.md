# Workflows send OpenRouter the provider's model ID

A workflow's `model` or `consolidate` step can use `openrouter/openai/gpt-4o-mini` with an OpenRouter credential. Checkfu sends `openai/gpt-4o-mini` to OpenRouter and records the configured model name and the cost OpenRouter reports. Native IDs such as `openrouter/auto` stay unchanged.

Config changes: none
