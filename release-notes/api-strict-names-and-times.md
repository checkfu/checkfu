# Names refuse control characters, and time filters take only documented times

A new or changed name of an agent, environment, automation, memory store, artifact, vault, credential, eval set, workspace, API key or budget can no longer hold a line break or another control character. Names already stored stay as they are: they can be read, listed and searched.

The time filters of the audit log, runs, automation runs, sessions, session events and usage take an RFC 3339 time with a time zone, such as `2026-12-18T00:00:00Z`. Usage also takes a date, such as `2026-12-18`. The refusal names the accepted forms.

Breaking: a request that creates or renames a resource with a control character in its name answers 400, and so does an update that sends such a stored name again. Send the name without it.

Breaking: these four lists no longer take a plain date in their time filters, and answer 400 to one: the audit log (`from`, `to`), runs (`from`, `to`), an automation's runs (`created_at[gt]`, `[gte]`, `[lt]`, `[lte]`) and a session's events (`created_at[...]`). Send `2026-12-18T00:00:00Z` in place of `2026-12-18`, which was read as that time. Usage still takes a date.

Breaking: a number such as `1.5` and a time without a time zone answer 400 in every time filter; before, they were read as some date.

Config changes: none.
