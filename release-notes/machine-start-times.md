# See where a machine's start time goes

The logs of a session's machine now say how long the platform took to give one (`open_ms`, on `workspace.machine.started` and `workspace.machine.restored`) apart from how long its files took (`duration_ms`), and a new `workspace.machine.set_up` line says how long the environment's setup took and whether it worked. Before, only the time to move the files was there. [Read deployment metrics](/self-hosting/metrics) lists the fields.

Python keeps its bytecode in `/home/agent/.cache/pycache` instead of in `__pycache__` folders beside the code, so running a project no longer adds those files to the session's workspace history. An environment that sets `PYTHONPYCACHEPREFIX` keeps its own value.

Config changes: none.
