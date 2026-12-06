# Personal Gateway shutdown readiness

Keep the personal Gateway on until the owner approves shutdown. A passing chat journey does not by itself establish migration readiness.

- [x] On `f04ec623`, complete a real browser click, a live Sparky-to-Luna fallback, and a one-tap model switch from the warning.
- [ ] Check saved-reply attribution and the browser activity label. The saved reply omits the fallback reason, and the browser row remains generic.
- [x] Confirm [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) is live (`1d9163dc`, 21:08 PT on December 5). The automatic disk check reported `REPAIRED` on its first boot.
- [x] Record the [10-run latency comparison](parity-matrix.md#latency-before-and-after-the-release). Both Main send figures fell. One local warm-up stall raised ordinary chat send p95 to 20.8 seconds.
- [ ] Verify the required schedules, connector reads, and alert delivery on Alcove. Record any outcomes the owner agrees to retire instead of migrating.
- [ ] Agree on a replacement for any Gateway-dependent chat or maintenance that must continue. Obtain explicit owner approval before stopping the Gateway.

See the [parity matrix](parity-matrix.md) for the release evidence.
