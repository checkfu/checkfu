# A File's mime_type and size_bytes are marked deprecated

The OpenAPI document marks a File's `mime_type` and `size_bytes` deprecated: they repeat `content_type` and `size`, which are the fields to read. Both are still sent; a later breaking release removes them.

Config changes: none
