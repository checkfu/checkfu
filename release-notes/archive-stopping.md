# An archived Session says while it is still being stopped

Archiving a Session answers after at most two seconds, even when its machine takes longer to stop. Until the machine is stopped and its last time is reported, the Session now carries `stopping: true`, in the answer to the archive and when you read it. Lists leave it out.

To count all of a Session's machine time before you delete it, archive it, read it until `stopping` is gone, and then read its events. If the time cannot be reported after three tries, `stopping` goes away too.

Config changes: none.
