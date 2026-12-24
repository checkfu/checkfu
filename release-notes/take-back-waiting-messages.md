# See and take back waiting messages in the dashboard

A session's page now lists the messages that wait behind its running turn, with who sent them when the message names someone. "Take back" removes one before it joins a turn, as `sessions:inputs cancel` and `DELETE /v1/sessions/{session_id}/inputs/{input_id}` already do. Scheduled messages are not listed there.

Config changes: none.
