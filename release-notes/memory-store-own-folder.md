# A memory store keeps the folder `/.checkfu` for itself

No memory can be at `/.checkfu` or under it; a write there answers 409. A memory that is already there can still be read and deleted.

Breaking: a write to a memory at `/.checkfu` or under it answers 409. If your app or agent writes there, use another path; you can still read and delete what is there.

Config changes: none
