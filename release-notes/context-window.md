# See how much of the context window a turn used

The dashboard shows the token count alongside the answering model’s context window. The Session, idle event and run include the optional field `context.window_tokens`. Custom providers and older records can lack a known window, so clients should still display `used_tokens` when the window is absent or null.

Config changes: none
