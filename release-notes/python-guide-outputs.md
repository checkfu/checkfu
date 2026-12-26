# The Python guide shows how to collect the files an agent made

The [Python SDK](/reference/python-sdk#files) page has an example that waits for the outputs of one turn and downloads them. Saving can end after `session.status_idle`, so a script that reads the outputs at once may get those of the turn before.

Config changes: none.
