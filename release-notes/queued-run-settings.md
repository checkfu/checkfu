# Waiting runs keep their own settings

A queued run with a spend limit, output schema, verification step or replay starts its own turn. Previously, two runs from the same sender could share a turn and the later run could replace the first run’s limit or other settings. Ordinary messages from the same sender still queue together.

Config changes: none.
