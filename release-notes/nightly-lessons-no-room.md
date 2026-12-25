# The nightly lessons recipe says when the lessons leave no room

When `/lessons.md` is so long that less than 100 characters remain for each Session, the `fit` step of the **Write nightly lessons** recipe now fails with "The lessons leave no room for the Sessions. Shorten /lessons.md or lower limit." Before, the curator got the Sessions without their text, and they counted as read. A failed run leaves its Sessions for the next one.

An Automation made from the recipe before keeps its old step. Copy the `fit` step from the recipe to change it.

Config changes: none.
