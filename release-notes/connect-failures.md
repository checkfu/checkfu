# Session connections report input and rendering errors

`checkfu sessions connect` now reports unexpected failures while reading a pipe or rendering events and exits with an error. Previously the command could wait indefinitely for input or report success after the renderer stopped.

Config changes: none.
