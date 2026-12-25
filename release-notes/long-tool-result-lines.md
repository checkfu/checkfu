# Long lines in tool results

A tool result larger than 50 KiB is shown to the model up to that limit even when most of it is one line. An API tool that answers with a large single-line body shows the status, the content type and the start of the body, then the note that says how many bytes were left out and where the whole result is saved. A result made of lines that fit still ends on a whole line.

Config changes: none.
