# A call that finds its machine replaced says whether it ran

When a tool call finds that the session's machine was replaced, the notice it gets now starts with what became of the call. "This call was not run." means the replacement was found before the call started. "This call may not have finished: the machine went away while it ran." means the machine was lost during the call. Either way the notice ends with "Check the files, then run the call again if it is still needed." Before, the notice described only the restored files, and a model could take it as a warning on a call that ran. A failed machine setup now says "Later setup steps did not run", not "Later steps did not run".

Config changes: none.
