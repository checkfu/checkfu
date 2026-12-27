# Tell a complete workspace search from an interrupted one

A match on the last line of the last file no longer marks the results as truncated just because it reached the requested limit. If stored file contents are missing, search returns HTTP 503 so you can retry without mistaking an incomplete search for no matches.

Config changes: none
