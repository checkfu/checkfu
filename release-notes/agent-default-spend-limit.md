# An agent can give its sessions a default spend limit

Agents accept `default_model_spend_limit_micro_usd` on create and update (`null` on update removes it), and each agent version pins it. A new session of the agent, whether it comes from the API, a channel or an automation, starts with that limit unless it is created with its own `model_spend_limit_micro_usd`. A session keeps the limit it started with. Forks keep their source's limit.

Config changes: none. Tenant storage gains a nullable column on agents and agent versions (migration 26).
