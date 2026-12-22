# Keep the deployment result when lock cleanup fails

The CLI warns if it cannot release the deployment lock and preserves the original outcome. Check the operation result and confirm no process owns the lock before removing a stale lock.

Config changes: none
