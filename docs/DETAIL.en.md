# Supervisor

Supervisor turns an ordinary session into a multi-agent orchestration hub. Dispatch execution subagents with `supervisor_dispatch` or `supervisor_dispatch_batch`; completion, failure, and cancellation callbacks arrive automatically, with no polling.

It provides dispatch and batch dispatch, automatic callbacks, a receipt panel (terminal receipts pop, running ones are recorded silently), watchdog checks that open a check when a child misses its report deadline, a `supervisor_status` board, and cleanup queues through `supervisor_cleanup` (`supervisor_purge` has been removed; the plugin no longer rewrites session logs).

A receipt is the record a subagent reports back to the supervisor: the supervisor sees the callback, and the merged Web client renders receipts as a divider in the chat stream and an entry in the session header.

To turn it off, disable "Supervisor" in Plugin Manager; set `watch` to `false` to stop only the watchdog; or call `supervisor_enable` with `enabled: false` to deactivate the current session.
