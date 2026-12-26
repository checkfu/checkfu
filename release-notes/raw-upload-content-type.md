# A raw file upload keeps the Content-Type it was sent with

`POST /v1/files` with a raw body takes the file's media type from the `content_type` query, then from the `Content-Type` header, then from the filename's extension. A header of `application/octet-stream`, or `application/x-www-form-urlencoded`, which `curl` sends when none is given, says nothing about the file, so the extension decides.

Breaking: a file sent as the raw body of `POST /v1/files` with a `Content-Type` header other than `application/octet-stream` or `application/x-www-form-urlencoded` is stored with that type, where the filename's extension decided before. `fetch` with a string body sends `text/plain;charset=UTF-8` by itself. Pass `content_type`, or send `application/octet-stream`, to keep the extension's type.

Config changes: none
