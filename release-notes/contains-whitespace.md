# The contains grader keeps spaces and line breaks

The `contains` grader now looks for the full expected text, including leading and trailing whitespace. For example, `" approved "` no longer matches `"unapproved"`. Turning off case sensitivity still preserves whitespace. The `exact_match` grader still trims both texts.

Breaking: Future runs of existing eval sets can fail cases that passed before. Remove surrounding whitespace from `expected` if you intended to match the shorter text. Saved grades stay unchanged.

Config changes: none.
