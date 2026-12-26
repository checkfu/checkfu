# Reads that were lost on the way

When Cloudflare loses a read on its way to stored data, the API answers `503` with `x-should-retry: true` instead of `500`. When the data's owner has too much to do, it answers `503` with `x-should-retry: false`, so the SDKs do not send the read again. An open event stream still reconnects, and waits longer each time. Writes still answer `500`, because they may have been made.

Config changes: none
