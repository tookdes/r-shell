# Selective maintenance: October 2026

This is the historical scope of PR #11, reviewed against fork commit `2a26bbb` and then reconciled against `cda4fe3`. It is not a current upstream version ceiling.

- GOODBOY008/r-shell #192: monitor CPU, memory page size and bandwidth samples on macOS; select the active network interface by observed traffic.
- #193: the fork already mounts sidebar tabs lazily and suspends hidden polling. Keep its newer connection/session handling. Retain file-browser log selections per connection.
- #197: extend the integration test wait budget for file-browser keyboard actions.
- Keep the fork’s positional-argument remote log commands. Validate PID and signal as numbers before constructing a remote kill command.

This pass does not change the SSH transport, ZMODEM, PTY flow control, authentication, or the transfer pipeline.
