# Deleting a workspace also deletes its Environments' setup layers

A deleted workspace's Environments left their stored setup, the installed packages and what a setup script wrote, in the storage bucket until it expired after 30 days. Deleting a workspace now deletes them with it, also for Environments that were archived or deleted before. A layer whose build is still running at that moment expires as before.

Config changes: none
