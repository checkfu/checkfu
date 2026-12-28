# Keep scheduled runs in order across daylight-saving gaps

When the clock skips forward, a missing scheduled time moves forward by the size of the gap. Checkfu now also runs any real time that comes before that shifted run. Two times that land on the same instant still fire only once.

Config changes: none
