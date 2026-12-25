# Names refuse control characters, and time filters take only documented times

A new or changed name of an agent, environment, automation, memory store, artifact, vault, credential, eval set, workspace, API key or budget can no longer hold a line break or another control character. Names already stored stay as they are: they can be read, listed and searched.

The time filters of the audit log, activity, runs, automation runs, session events and usage take an RFC 3339 time with a time zone, such as `2026-12-18T00:00:00Z`, or a date, such as `2026-12-18`, which is read as its start in UTC. The session list takes a time only, as before. The refusal names the accepted forms.

Breaking: a request that creates or renames a resource with a control character in its name answers 400, and so does an update that sends such a stored name again, as saving the agent form in the dashboard does. Rename the resource first.

Breaking: a number such as `1.5`, a time without a time zone and a day that does not exist answer 400 in every time filter; before, they were read as some date. In Python, `datetime.now(timezone.utc).isoformat(timespec="seconds")` works in every filter; `datetime.utcnow().isoformat()` has no time zone.

Config changes: none.
