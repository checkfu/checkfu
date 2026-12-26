# Access changes no longer fail with the audit log

Creating or archiving an API key, changing a workspace's members, and creating, accepting or revoking an invitation now succeed even when their audit entry cannot be written. Before, such a request answered an error although the change was saved, and the secret of a new key or invitation was never shown.

The entry is tried three times and recorded once. If it still cannot be written, the API Worker logs `Audit entry not recorded` with the workspace, the action and the resource. Other changes log the same line when their entry is given up because other entries were written first five times in a row; before, nothing said so.

Config changes: none
