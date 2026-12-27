# Resume a process watch after the matching line

When several lines arrive together, pass the returned byte offset to the next `process_watch` to catch later matches. A watch waits for a newline or process exit before matching a line. If the watch times out halfway through a line, its offset lets the next watch see the whole line.

Config changes: none.
