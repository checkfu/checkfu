# A machine snapshot that cannot start is dropped

Cloud machines of an Environment with setup start from a prepared snapshot when there is one. When a machine cannot start from it but starts without it, Checkfu now drops the record of that snapshot, unless a lost connection, a timeout or a fault of the platform explains the failure. Later machines unpack the stored setup at once instead of trying the snapshot first each time. The next build of the setup saves a new snapshot.

Config changes: none.
