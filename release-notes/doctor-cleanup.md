# Doctor reports incomplete probe cleanup

If a temporary resource cannot be removed, `checkfu doctor --probe` now exits with a failure and lists its kind and ID. Cleanup continues after an error or a two-second timeout on an individual resource. Any original probe error stays in the report.

Config changes: none.
