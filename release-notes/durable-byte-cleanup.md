# File and Artifact deletion retries survive a restart

If storage is temporarily unavailable, Checkfu keeps retrying byte cleanup for newly deleted Files and Artifacts, including expired Files. A restart no longer leaves cleanup waiting for another delete request.

Config changes: none
