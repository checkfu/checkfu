# Deleting a workspace also deletes its Environments' setup layers from the bucket

The stored setup of a deleted workspace's Environments, the installed packages and what a setup script wrote, stayed in the storage bucket until it expired after 30 days. Deleting a workspace now deletes those objects with it, also for Environments that were archived or deleted before.

Two things are not deleted with the workspace:

- A container snapshot. After a build Checkfu can also save a snapshot of a machine that holds the same setup. Cloudflare keeps it outside the bucket.
- A layer that a rebuild stores while the workspace is being deleted. It expires after 30 days.

Config changes: none
