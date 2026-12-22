# Checkfu for Python

Use Python 3.10 or later. From the repository root, install with `python -m pip install ./packages/sdk-python` and follow the [quickstart](../../apps/docs/reference/python-sdk.mdx). This package is distributed from source.

The SDK builds matching sync and async methods from the generated route table. Each entry names the HTTP verb, parameterized path, call style and whether the operation accepts `idempotency_key=`. Both clients raise `TypeError` before sending an unsupported key. Use path arguments in order, `params=` for query parameters and `body=` for JSON. For event streams, use `contextlib.closing` or `contextlib.aclosing` when stopping early.

## Verify from the repository root

```sh
python3 -m venv packages/sdk-python/.venv
py="$PWD/packages/sdk-python/.venv/bin/python"
"$py" -m pip install ./packages/sdk-python
"$py" -I -m unittest discover -s packages/sdk-python/tests
CHECKFU_TEST_PYTHON="$py" bun run --cwd tools/release test Python.test.ts
bun run generate:check
```

The integration test executes the documented snippets against a temporary local API, replays the session asynchronously and checks a typed missing-resource error. Regenerate the route table with `bun run generate` after API changes.
