# Personal Gateway shutdown readiness

Keep the personal Gateway on until the owner approves shutdown. A passing chat journey does not by itself establish migration readiness.

- [x] On `f04ec623`, complete a real browser click, a live Sparky-to-Luna fallback, and a one-tap model switch from the warning.
- [ ] Check saved-reply attribution and the browser activity label. The saved reply omits the fallback reason, and the browser row remains generic.
- [ ] Confirm [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) after rollout. The worker disk recovered, but the new boot-time disk check and latency changes are not yet verified live.
- [ ] Verify the required schedules, connector reads, and alert delivery on Alcove. Record any outcomes the owner agrees to retire instead of migrating.
- [ ] Agree on a replacement for any Gateway-dependent chat or maintenance that must continue. Obtain explicit owner approval before stopping the Gateway.

See the [parity matrix](parity-matrix.md) for the release evidence.
