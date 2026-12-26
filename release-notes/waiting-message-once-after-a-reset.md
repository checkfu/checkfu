# A waiting message appears once after a reset

When a reset ended a turn while another message waited in it, the model could see that message twice in the next turn, the first time with unfinished work. It now sees the message once.

Config changes: none
