# Surface failed Session reads

An unavailable Session snapshot now returns a server error instead of a misleading 404. If Checkfu cannot read queued inputs, it rejects the submission until it can check the queue’s image limit.

Config changes: none
