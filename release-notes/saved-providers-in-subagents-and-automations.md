# A saved provider key runs subagents, image input and automation model steps

A model of a provider your workspace saved with an address now works for a listed subagent and for image input, as it already did for an agent's own turns. An automation's model step runs on any saved provider credential whose provider serves Chat Completions, no longer on OpenRouter only: name its model `provider/model`, the way `/v1/models` lists it. A step on a model with a listed price is priced from that price.

Config changes: none
