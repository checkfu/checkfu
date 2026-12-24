# The dashboard compares eval runs of different set versions correctly

- The sentence that names the better run counts only the cases both runs have, as the API does. Before, it could say "it passed 2 of 2 cases, against 2".
- A case that one run does not have shows "Not in this run". Before, it showed "Running" although the run was completed.
- The runs of a set show which version of the set they ran.

Config changes: none.
