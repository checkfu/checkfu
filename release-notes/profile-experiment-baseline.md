# Profiles that follow the latest version wait for an experiment

While an experiment runs, a profile that follows the latest version stays on the baseline. It moves to the candidate when you promote it. When you discard the experiment, it moves to the version that restores the baseline. Before, every such profile moved to the candidate as soon as the experiment started, so everyone who used it got the candidate, and nobody was counted.

A profile that a running experiment has already moved stays on the candidate until you promote or discard. To bring it back earlier, move it to `latest` again: it takes the baseline now and keeps following.

Config changes: none
