# Keep recovery active when a scheduled message arrives

A message that becomes due during a running turn now preserves the turn’s recovery deadline. If the runner stalls, recovery can resume the turn and process queued messages without waiting for another request.

Config changes: none
