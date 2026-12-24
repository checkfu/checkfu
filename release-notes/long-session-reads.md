# Long sessions fork, search and load faster

Forking a session, searching its history and listing a rare event type no longer read the whole event log. In a session of 50,000 events, each page a fork copies reads about 400 rows instead of 50,000. The first use of an existing session after the upgrade builds three small indexes.

Config changes: none
