# Two requests for the same Agent version both succeed

When two requests move a session to the same `agent_version` at once, both answer 200. The session moves once and its log has one `session.agent_updated`. The second request still changes the title, metadata and other settings it names. A request for a different version still answers 409 when another move came first.

`GET /v1/sessions?memory_store_id=` lists the sessions that use the memory store now. A session whose new Agent version dropped the store leaves that list.

A session that was moved before this release is corrected the next time it moves, or when `agent_version` is sent again with the version it has.

Config changes: none
