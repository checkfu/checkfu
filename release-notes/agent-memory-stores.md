# An agent can give every one of its sessions memory stores, its own default store among them

An agent can list `memory_stores` that every session of the agent mounts with no mount of its own: `{"type":"memory_store","memory_store_id":...}` for a store you made, or `{"type":"default"}` for the agent's own store. The default store is made the first time a session needs it, and the agent is told to keep its notes in `notes.md` at its root. The list is pinned per agent version. A session's own mount of the same store replaces the agent's. Sessions opened by automations and chat channels get the stores too. Tenant migration 30 adds the `memory_stores` column.

Config changes: none
