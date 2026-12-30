# Python retries a damaged compressed JSON response when safe

Both Python clients now handle corrupt compressed JSON responses as unreadable receipts. They honor the server’s retry instructions and preserve the recovery advice if a write may have succeeded. A failed HTTP response still reports its status, and a damaged file download still raises a decoding error.

Config changes: none
