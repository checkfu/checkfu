Files and artifacts are looked up by id through a directory row that names their workspace. The row was written after the record. A cut in between left a record that a retry found complete, so the retry returned without writing the row, and the lookup fell back to the default workspace.

The row is now written first, in all four places that create a file or an artifact: the API, a session's saved files and artifacts, and the file step of a workflow. A row without a record only sends a lookup to the right workspace, which answers that nothing is there. If the row cannot be written, a session's save and a file commit release their reservation, as they do when the create fails.

Not covered: the listing row and the created event are still written after the record, so a cut there still loses them.

Checked by failing the row write once for a session file, a session artifact and an artifact created with an idempotency key, then saving again: each is known in its workspace. Without the change all three are unknown. The workflow file step has the same change but no test of its own.
