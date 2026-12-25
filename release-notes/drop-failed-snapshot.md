# A machine snapshot that does not start is tried only once

Cloud machines of an Environment with setup start from a prepared snapshot when there is one. When a machine cannot start from it but starts without it, Checkfu now drops the record of that snapshot. Later machines unpack the stored setup at once instead of trying the snapshot first each time. The next build of the setup saves a new snapshot.

Config changes: none.
