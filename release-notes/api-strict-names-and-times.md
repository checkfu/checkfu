# Names refuse control characters, and time filters take only documented times

A new or changed name of an agent, environment, automation, memory store, artifact, vault, credential, eval set, workspace, API key or budget can no longer hold a line break or another control character. Names already stored stay as they are: they can be read, listed and searched.

The time filters of the audit log, runs, automation runs, sessions, session events and usage take an RFC 3339 time with a time zone, such as `2026-12-18T00:00:00Z`. Usage also takes a date, such as `2026-12-18`. The refusal names the accepted forms.

Breaking: a request that creates or renames a resource with a control character in its name answers 400, and so does an update that sends such a stored name again. A time filter in another form, such as `1.5`, a time without a time zone, or a date outside usage, answers 400; before, it was read as some date.

Config changes: none.
