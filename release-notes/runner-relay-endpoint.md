# A runner can send a machine's request out through Checkfu

A new runner endpoint, `POST /v1/environments/{environment_id}/sessions/{session_id}/egress`, takes one request of a self-hosted session's machine (its method and https URL in headers, its body as the body) and sends it out through that session's workspace. The workspace applies the environment's allowed hosts and adds the session's repository and machine credentials, as it does for a Checkfu-hosted machine, so those credentials never reach the runner. It answers with the destination's status, headers and body. It is authenticated with the environment's runner key and only serves sessions of that environment. This is the first part of mounting private repositories on self-hosted environments; the runner does not use it yet.

Config changes: none.
