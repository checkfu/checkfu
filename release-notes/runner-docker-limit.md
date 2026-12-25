# A self-hosted runner says when Docker does not answer, and gives up

When a Docker command of `checkfu runner` takes longer than 10 seconds, the runner now prints which one it waits for. After two minutes it gives up. If the command was needed to start the runner, the runner ends with that error. If it was for one session's container, that session gets the error and the others go on. Before, the runner waited without a word and without an end.

The download of an image has no limit, because its time depends on the image and your connection. The commands that an agent runs keep their own time limits.

Config changes: none.
