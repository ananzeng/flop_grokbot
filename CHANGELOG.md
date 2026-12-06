# Changelog

## 1.7.0 - 2026-12-06

### Changed

- Upgrade `@flop-labs/cli` `^0.10.8` -> `^0.11.0` (installed 0.11.0). It brings `@flop-labs/sdk` 0.14.1 -> 0.15.0, which admits runtime spec `1014047` (qualified range now 1013000-1014047). The public testnet runtime moved to 1014047, so with CLI 0.10.8 / SDK 0.14.1 `session run` stopped before opening a channel with `Unsupported runtime spec version 1014047; qualified spec versions are 1013000…1014017`. Nothing was submitted on-chain in that failure.
- `@flop-labs/sdk` is now a direct dependency (`^0.15.0`): `durable-session.mjs` and `session-offers.mjs` import `FlopClient`, `runDirectSession` and `listDirectSessionOffers` from it, so they no longer rely on hoisting from the CLI.
- `@polkadot/keyring`, `@polkadot/util`, `@polkadot/util-crypto` `^13.5.6` -> `^14.0.3`, matching the CLI/SDK. This removes the "`@polkadot/util` has multiple versions" warning printed on every CLI call. The repo only uses `Keyring`, `decodeAddress`, `cryptoWaitReady`, `u8aToHex` and `stringToU8a`, which are unchanged.

### Compatibility notes

- No code changes were needed. SDK 0.14.1 -> 0.15.0 and CLI 0.10.8 -> 0.11.0 keep the same public typings for `runDirectSession`, `listDirectSessionOffers`, `forceOpenCall`, faucet claim and `expireForceOpen`, and the same `session run` / `session offers` / `faucet request` flags. CLI 0.11.0 adds `miner declare-gpu` (unused here).
- 0.15.0 also adds bounded-fee local signing for channel opens (not used by the force-open path here).
- v1.6.0 behaviour (SIGKILL after timeout, `--max-hours` during submit, nonce rules, offers precheck) is unchanged.
- Fees on testnet are high right now: a `forceOpen` was estimated at about 3.18 FLOP (read-only `paymentInfo`, fee multiplier about 417x) on top of the escrow. Keep the balance above `max-flop + ~3.5`.

## 1.6.0 - 2026-12-05

### Fixed

- The testnet faucet force-claim loop could hang forever when the official CLI child ignored `SIGTERM` after a `spawnSync` timeout. On 12/3 and 12/4 the main-wallet loop stalled with no new attempts until `--max-hours` should have ended the run, because the time cap was only checked at the start of each iteration.
- Faucet submits now use an async spawn: at the timeout the child (and its process group, when possible) receives `SIGTERM`, then `SIGKILL` a few seconds later if it is still alive. The promise always settles instead of hanging.
- `--max-hours` is also enforced while a submit is in flight. A stuck claim is aborted and the loop stops cleanly; the status file is written with `stopReason` / `status` `max_time`.
- Each attempt logs a start line before the CLI is spawned, and a watchdog line every 30 seconds while still waiting, so a stall is visible in the log.

### Tests

- Added a fake CLI that ignores `SIGTERM`. The spawn helper and the claim loop both return within the deadline, and the child is reaped.

Nonce reuse, stop-on-429/abuse/ineligible, and `faucet_busy` higher-nonce rotation from v1.5 are unchanged.
