# A channel's status reads what it has done, and its page shows a failing delivery

A channel registered by hand no longer says "Finish setup at the vendor" forever. In the Channels list and on the channel's page, it reads **Connected** once a message has come in. It reads **Ready** when no setup steps are left, and "Finish setup" only while steps remain. The channel's page also shows when the newest delivery failed and why, such as "The last delivery failed: the vendor refused the reply." A later successful reply clears it. The page no longer asks the catalog for an entry for a custom channel, which has none.

Config changes: none.
