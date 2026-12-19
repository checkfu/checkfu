# Piped `checkfu sessions connect` prints only the new replies

With piped input, `checkfu sessions connect` now starts at the Session's end, so `stdout` holds only the replies to the piped lines instead of the whole history first. Pass `--after 0` to replay everything as before. Interactive use is unchanged.

Config changes: none
