# Large workspaces list and compare faster

Listing one folder of a workspace and comparing two of its commits now read only the parts of the file list that hold the folder or the changes. Before, both read the whole list, on every page of a folder. In a test workspace of 15,000 files, listing the top folder went from 71 stored parts read to fewer than 12, and a one-file comparison to fewer than 5.

Config changes: none.
