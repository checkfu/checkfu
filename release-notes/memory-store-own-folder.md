# A memory store keeps the folder `/.checkfu` for itself

No memory can be at `/.checkfu` or under it; a write there answers 409. A memory that is already there can still be read and deleted.

Breaking: no memory can be at `/.checkfu` or under it; a write there answers 409.

Config changes: none
