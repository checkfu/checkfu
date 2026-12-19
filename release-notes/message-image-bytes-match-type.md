# A message image's bytes must match its media_type

An inline `base64` image in `user.message`, `initial_events` or `user.custom_tool_result` whose first bytes are another type than its `media_type` now returns `400`, for example `events[0] image 2 is PNG data sent as image/jpeg.`. Before, it was stored and sent to the model under the wrong type. Chat channel images already had this check, and both now share it. A `file_id` image is still taken at its File's `content_type`.

Config changes: none.
