# runWithLocalTools follows the session's event stream

`runWithLocalTools` now takes the SDK client itself and follows the session's event stream until the turn ends, instead of polling 50 times 50 ms apart and then giving up. A slow turn no longer fails with "exceeded maxIterations"; pass `signal` to stop waiting. The `maxIterations` and `pollIntervalMs` options are gone.

Config changes: none
