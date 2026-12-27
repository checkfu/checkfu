# Dashboard hosts can require limited network access for managed machines

Hosts that pass `{ limitedNetworking: true }` to `renderCoreRoute` start new managed environments with an empty list of allowed hosts. You can still rename an existing unrestricted environment. To change its setup, choose Limited first.

The default Dashboard and self-hosted runners keep their existing network settings.

Config changes: none.
