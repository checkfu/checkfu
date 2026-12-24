# Show what a history search matched

A search of earlier messages finds a word in any form, so "deploying" finds "deploy" and "cafe" finds "Café". In a long message the excerpt could still show other text, because it looked for the word exactly as typed. It now shows the match, for `history_search`, `search_history` and `POST /v1/history_stores/{id}/search`. When several words are searched, it shows the longest rather than whichever comes first.

Config changes: none.
