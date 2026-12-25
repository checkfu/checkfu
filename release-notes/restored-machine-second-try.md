# A machine whose snapshot cannot be set up starts without it

A cloud machine can start from its Environment's prepared snapshot and still fail while Checkfu sets it up. Checkfu now starts it once more without the snapshot, as it already did when the start itself failed. If that works, the record of the snapshot is dropped, unless a lost connection or a timeout explains the first failure. Both tries together have the same time for the setup as one start without a snapshot.

Config changes: none.
