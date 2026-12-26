# Download a file into a folder with the CLI

`checkfu files download`, `checkfu artifacts download` and `checkfu sessions:workspace download-file` now take a folder for `--output`, and write the file there under its own name. Before, `--output .` answered that `.` already exists. A folder that does not exist is now named in plain words.

Breaking: `--output -` is now refused with exit code 2. Before, it wrote a file named `-` in the current directory, not to standard output. A script that reads that file must pass `--output ./-`.

Config changes: none
