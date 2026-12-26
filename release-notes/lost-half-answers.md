# Clearer errors when an answer is lost half-way

- When the connection breaks while an answer arrives, the TypeScript SDK and the CLI now say that the connection failed, as they do when no answer came. After a write they add that it may have been done. They showed `Decode error` or the text of the runtime before.
- `checkfu run` then names the session and says that the prompt may still be running, and exits with `7`. It exited with `1` and named no session before.
- The CLI ends about two seconds after an error status whose body does not come. It waited several minutes before.
- When a gateway answers with a web page, the message of the SDK error has the title of the page, such as `HTTP 502: 502 Bad Gateway`. It was `HTTP 502: <!doctype html>` before.

Breaking: `checkfu run` exits `7` when the connection breaks while an answer arrives, where it exited `1`. The prompt may still be running and be paid for: read the session that the error names before you send it again.

Config changes: none
