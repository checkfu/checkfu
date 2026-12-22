# Python checks configuration at startup

Both Python clients raise `ValueError` when a required setting is missing or blank. The error names the constructor argument and its environment variable.

Config changes: omit `base_url` or `api_key`, or pass `None`, to read from the environment. Empty strings no longer fall back to environment values.
