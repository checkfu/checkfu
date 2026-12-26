# Backup models

An agent's `model` takes `fallbacks`, up to three models to move to when the provider of the first one stays
unavailable. Before, a provider that kept answering 429 or 5xx ended the turn with `session.error` and
`retries_exhausted`, and a scheduled run nobody watches stayed failed.

A request that fails before any reply starts is tried twice more, and then the rest of the turn runs on the next
model. When the provider asks for a wait of more than ten seconds with `Retry-After`, the turn moves at once. When a model sends nothing for the idle timeout, the turn moves at once, unless a spend cap applies: then it ends. The session's log says so with `session.model_fallback`, which names both models and what the provider
answered, and each request is priced on the model that ran it. The next turn starts on the first model again. A billing
or authentication failure does not move the turn: a person has to fix it. Neither does a reply that already started.

A session can name its own with `agent.overrides.model.fallbacks`; an empty list turns the agent's off. An agent with
its own provider credential can only name models of that provider. Without one, backups run on the deployment's keys, so a
backup whose provider has none is refused when the agent or session is saved. `GET /v1/capabilities` lists `model_fallbacks`.

An agent without `fallbacks` stays on its model. The notes "A turn waits out a model provider's bad minutes" and
"A model that sends nothing is tried again before the turn fails" say how often a request is tried again.

Config changes: none
