# Recover missing Python SDK responses

Both Python clients now treat empty or malformed JSON responses as read failures. Safe retries reuse the same idempotency key. If the response still cannot be read, the exception explains how to recover a keyed write or complete the same file upload.

Config changes: none
