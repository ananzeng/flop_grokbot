# Changelog

## 1.6.0 - 2026-12-05

### Fixed

- The testnet faucet force-claim loop could hang forever when the official CLI child ignored `SIGTERM` after a `spawnSync` timeout. On 12/3 and 12/4 the main-wallet loop stalled with no new attempts until `--max-hours` should have ended the run, because the time cap was only checked at the start of each iteration.
- Faucet submits now use an async spawn: at the timeout the child (and its process group, when possible) receives `SIGTERM`, then `SIGKILL` a few seconds later if it is still alive. The promise always settles instead of hanging.
- `--max-hours` is also enforced while a submit is in flight. A stuck claim is aborted and the loop stops cleanly; the status file is written with `stopReason` / `status` `max_time`.
- Each attempt logs a start line before the CLI is spawned, and a watchdog line every 30 seconds while still waiting, so a stall is visible in the log.

### Tests

- Added a fake CLI that ignores `SIGTERM`. The spawn helper and the claim loop both return within the deadline, and the child is reaped.

Nonce reuse, stop-on-429/abuse/ineligible, and `faucet_busy` higher-nonce rotation from v1.5 are unchanged.
