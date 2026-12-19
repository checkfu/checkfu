# The SDK uploads files over 16 MiB in parts

`client.files.upload` accepts files of up to 500 MiB. A file over 16 MiB is sent in 8 MiB parts, each retried on its own after a failure, and completed with its SHA-256; a smaller file is still sent in one request. `client.files.content` and `client.files.bytes` read files of up to 500 MiB.

Config changes: none
