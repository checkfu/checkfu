# Two `checkfu --help` examples corrected

The second example of `checkfu sessions:events stream --help` printed `null` for every event without text; it now prints each event's number and type. The example of `checkfu environments create --help` no longer creates a second Environment named `default`.

Config changes: none
