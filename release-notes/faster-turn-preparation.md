# Start a turn with fewer calls between objects

Preparing a turn no longer asks the Session where its workspace is saved, nor for machine credentials when none are bound. A first turn makes three calls fewer before the model starts, and a later turn one fewer.

Config changes: none.
