# Long-running Session streams release consumed data

The Promise SDK now releases consumed event stream chunks while the connection remains open, including when the idle timeout is disabled. Keepalive bytes still reset the idle deadline.

Config changes: none
