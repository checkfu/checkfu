# A session created twice at once

A session created twice at once with one `key` keeps the settings of the request that opened it. The other request gets that session as it is, or a 409 with `if_exists: "fail"`. The same holds for an `Idempotency-Key`.

Config changes: none
