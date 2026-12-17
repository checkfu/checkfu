# Checkfu 0.0.7: hosted sessions save their files, and an upgrade can go back

Hosted sessions and bots now save their files through the workspace agent (the machine made its control directory too late for the agent to use it, so no save had ever recorded a commit: Files, put-back and fork had nothing to read), and a turn that stops at its spending limit saves at its end. Storage changes now only add, and a release opens data written by a newer one down to a compatibility floor, so the next upgrade can be taken back. A deploy plans its model providers from the stage's env file alone, and `checkfu deploy --env-file` passes that file on (the CLI moves to 0.0.7; the SDK is unchanged at 0.0.6). 0.0.7 adds no schema step over 0.0.6, so a stage on 0.0.6 upgrades in place and goes back with a redeploy.

Config changes: none
