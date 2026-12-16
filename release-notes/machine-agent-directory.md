# Hosted sessions save their files again

A hosted session's machine could not save through the workspace agent, so its Files, put-back-before-a-turn and fork had nothing to work from while the session itself ran. The sandbox runtime mounts its own `/run` when a machine starts, which hid the agent's control directory, and the agent could not make it. The machine now makes the directory before it starts the agent, and its setup fails, with the reason, when the directory cannot be made. Machines already running keep the old start until they sleep or end.

Config changes: none
