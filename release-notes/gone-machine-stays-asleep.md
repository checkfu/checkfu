# A session whose machine stopped by itself starts no new one just to sleep

When a session's machine on Cloudflare stopped by itself, as when its host restarted, the next idle check started a new machine, restored the workspace into it, kept it for another idle time and then saved the same files again. The check now asks whether the machine still runs, and puts the session to sleep if it does not. The next command starts a machine from the last save and is told that the one before was replaced, as it was until now.

The log line `workspace.machine.gone` names the session and when its workspace was last saved. Checkfu also removes a machine it found to be gone, so that the next command starts from the last save and not among an older machine's files. This check is only for machines on Cloudflare.

Config changes: none.
