# A deleted Session gets no more Files

When a Session is deleted while its outputs are still being saved, the save adds no File once the delete has marked the Session in its workspace. The same holds for an image inside a message that is being sent through the API at that moment. The bytes already stored are removed. A delete marks the Session before it answers, except when one of its first steps fails: then its retry does so, and an output that finishes before that is still added. Files saved before the delete stay, as before.

A fork that was cut off and sent again with the same `Idempotency-Key` is now in the Session list like any other.

Config changes: none.
