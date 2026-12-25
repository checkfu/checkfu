# Log lines of model requests and stored workspaces name what they belong to

Four log lines of the Pi harness now have `session_id`: a model request tried again, one tried again without its images, a refusal that got the standard text, and requests stopped when a Session opens again. The log lines of a stored workspace history now have `lineage_id`, on its calls and on its failed background jobs.

Config changes: none.
