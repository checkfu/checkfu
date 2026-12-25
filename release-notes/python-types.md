# The Python client is typed

`Checkfu` and `AsyncCheckfu` now ship types for every method, generated from the API description. An editor completes method names and shows what each one does, and `mypy --strict` or Pyright reports a wrong name, a missing path value or an unsupported `idempotency_key`. Bodies and results stay plain dictionaries. Nothing changes when the client runs.

Config changes: none.
