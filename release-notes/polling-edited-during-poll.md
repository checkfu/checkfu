# Keep polling after its settings change during a poll

An automation whose polling was edited while a poll was running stopped polling until it was edited again. It now polls with the new settings, and a shorter interval takes effect at once instead of after the old one runs out.

Config changes: none
