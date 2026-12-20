# A misspelled query parameter is refused

A list or read request whose query parameter is close to one the endpoint declares now answers `400 Unknown query parameter agent; did you mean agent_id?`, instead of ignoring the filter and answering with everything. "Close" means a misspelling, a missing `_id` or plural `s`, or a bracketed form such as `metadata[team]`. Names far from any declared one are still ignored, so a newer client's parameters keep working against an older server. `name[]` is still read as `name`.

Config changes: none.
