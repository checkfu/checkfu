# A too-large events send names its limit and how to send a large image

`POST /v1/sessions/{session_id}/events` with a body over 802,816 bytes now answers 413 `Request body is too large: sending events takes at most 802816 bytes. Upload a large image with POST /v1/files and send it as "source": {"type": "file", "file_id": ...}.`, where before it said only `Request body is too large.`. The limits page now says base64 images count toward that body limit.

Config changes: none.
