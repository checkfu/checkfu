# Long sessions fork and search faster

Forking a session and searching its history again no longer read the whole event log. In a session of 50,000 events, each page a fork copies reads about 400 rows instead of 50,000. The first use of an existing session after the upgrade builds two small indexes, which takes under a second for a session of that size.

Config changes: none
