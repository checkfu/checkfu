# The CLI needs fewer flags for an artifact with one file

`checkfu artifacts download` no longer needs `--file` when the artifact version has one file. With more files it says how to list them. When you pass plain text to a flag that takes an object, such as `--file a.txt` on `artifacts create`, or leave out a field whose flag has another name, the error now names the flag and what it takes.

Config changes: none
