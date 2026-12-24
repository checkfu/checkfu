# Read what the agent thought from the event list

Listing or streaming a Session's events with `include=thinking` puts the text of each finished `agent.thinking` event in its `content`, cut at 16,384 characters. The text was only available as a live preview, so a client that opened the Session later, or lost the stream, could not show it. Without the parameter the event is empty, as before. `GET /v1/capabilities` names this `thinking_text`.

Config changes: none
