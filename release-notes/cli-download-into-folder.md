# Download a file into a folder with the CLI

`checkfu files download`, `checkfu artifacts download` and `checkfu sessions:workspace download-file` now take a folder for `--output`, and write the file there under its own name. Before, `--output .` answered that `.` already exists. A folder that does not exist is now named in plain words.

`--output -` is now refused. It wrote a file named `-` before, not to standard output. Write `--output ./-` if you want that name.

Config changes: none
