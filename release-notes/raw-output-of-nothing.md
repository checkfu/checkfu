# `-r` prints nothing for a missing value

With `--raw-output` (`-r`), `checkfu` prints an empty line when the value that `--transform` picks is missing or `null`. In a script such as `COMMIT_ID=$(checkfu ... --transform data.1.id -r)`, the variable is then empty, and the next command says which ID it needs. Without `-r` the output is still the JSON `null`.

Breaking: a script that compares the output of `-r` with `null` must check for an empty value.

Config changes: none
