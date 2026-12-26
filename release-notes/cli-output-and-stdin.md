# `checkfu` says why its output could not be written

When `checkfu` cannot write its answer, because the disk is full or the program that reads it has ended, the error names the reason. The exit code is still `1`. A change the command made on the server stays made.

`checkfu run -` exits `2` and says how to pass the text. It used to send `-` to the model as the prompt.

Config changes: none.
