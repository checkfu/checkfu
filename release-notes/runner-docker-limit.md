# A self-hosted runner says when Docker does not answer, and gives up

When a Docker command of `checkfu runner` takes longer than 10 seconds, the runner now prints which one it waits for. After two minutes it gives up. If the command was needed to start the runner, the runner ends with that error. If it was for one session's container, that session gets the error and the others go on. Before, the runner waited without a word and without an end.

When Docker has to download an image, the runner names the image at once and waits without a limit, because the time depends on the image and your connection. If Docker cannot get it, the runner prints Docker's reason. The commands that an agent runs keep their own time limits.

The runner also says when it has had no free place (`--capacity`) for 10 seconds, so that new work waits.

Config changes: none.
