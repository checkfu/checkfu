# Run lists without eval cases no longer slow down with the number of evals

Leaving eval cases out of a run list or of the failure groups reads the workspace's eval runs once per request. It read them again for every run in the index, which for 5,000 runs and 100 evals of 20 cases took seconds.

Config changes: none
