# A failed upload of an empty file no longer advises a key

When every try to upload an empty file fails and the server may have stored it, the Python client's error now says to check before sending it again. It named an `idempotency_key`, which `files.upload` does not take.

Config changes: none.
