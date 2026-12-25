# A raw file upload keeps the Content-Type it was sent with

`POST /v1/files` with a raw body takes the file's media type from the `content_type` query, then from the `Content-Type` header, then from the filename's extension. A header of `application/octet-stream`, or `application/x-www-form-urlencoded`, which `curl` sends when none is given, says nothing about the file, so the extension decides.

Config changes: none
