# Audit requests flag reversed dates

Breaking: `GET /v1/audit` and `GET /v1/audit/export` now return HTTP 400 when `from` is later than `to`. Check the order of the two dates before retrying. Equal bounds still return an empty result with HTTP 200.

Config changes: none.
