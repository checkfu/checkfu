# Access changes succeed without their audit entry

Creating or archiving an API key, changing a workspace's members, and creating, accepting or revoking an invitation succeed even when their audit entry cannot be written, so the secret of a new key or invitation is always shown.

The entry is tried three times and recorded once. If it still cannot be written, the API Worker logs `Audit entry not recorded` with the workspace, the action and the resource. Other changes log the same line when their entry is given up because other entries were written first five times in a row.

Config changes: none
