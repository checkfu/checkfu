# The agent is told about archived tool results it cannot search

With `event_archive_after_turns` set, the tool results of older turns move out of a Session's log. `search_history` did not mention them, so an agent could read "no matches" as "it was never there". It now says how many entries it could not search. Archived results that would have matched no longer take the places of matches it can show.

`read_history` now says that an archived result cannot be read, where it gave an empty text before.

Config changes: none
