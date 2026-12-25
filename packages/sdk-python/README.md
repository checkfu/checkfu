# Checkfu for Python

Pass `base_url` and `api_key` to either client or set `CHECKFU_BASE_URL` and `CHECKFU_API_KEY`. Only omitted arguments and `None` read from the environment. Missing or blank settings raise `ValueError` at construction, even when an explicitly blank argument has an environment fallback.

Use Python 3.12 or later. From the repository root, install with `python -m pip install ./packages/sdk-python` and follow the [quickstart](../../apps/docs/reference/python-sdk.mdx). This package is distributed from source.

The SDK builds matching sync and async methods from the generated route table. Each entry names the HTTP verb, parameterized path, call style, whether the operation accepts `idempotency_key=` and whether it is safe to repeat. `_resources.pyi`, generated from the same document, types them. Both clients raise `TypeError` before sending an unsupported key. Use path arguments in order, `params=` for query parameters and `body=` for JSON. For event streams, use `contextlib.closing` or `contextlib.aclosing` when stopping early.

## Verify from the repository root

```sh
python3 -m venv packages/sdk-python/.venv
py="$PWD/packages/sdk-python/.venv/bin/python"
"$py" -m pip install ./packages/sdk-python
"$py" -I -m unittest discover -s packages/sdk-python/tests
"$py" -m pip install mypy && "$py" -m mypy --strict packages/sdk-python/tests/typed_usage.py
CHECKFU_TEST_PYTHON="$py" bun run --cwd tools/release test Python.test.ts
bun run generate:check
```

CI runs the installed tests in the release leg on every PR, merge group and push to main. Locally, set `CHECKFU_TEST_PYTHON` to the absolute path of the installed environment’s interpreter to enable the integration test.

The integration test executes the documented snippets against a temporary local API, replays the session asynchronously and checks a typed missing-resource error. Regenerate the route table with `bun run generate` after API changes.
