# Personal Gateway shutdown readiness

Keep the personal Gateway on until the owner approves shutdown. A passing chat journey does not by itself establish migration readiness.

- [x] On `f04ec623`, complete a real browser click, a live Sparky-to-Luna fallback, and a one-tap model switch from the warning.
- [ ] Verify that saved replies show fallback attribution and browser rows show the click target after reload. The fixes shipped, but deployment is not proof.
- [x] Confirm [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) is live (`1d9163dc`, 21:08 PT on December 5). The automatic disk check reported `REPAIRED` on its first boot.
- [x] Record the [10-run latency comparison](parity-matrix.md#latency-before-and-after-the-release). Both Main send figures fell. One local warm-up stall raised ordinary chat send p95 to 20.8 seconds.
- [x] Record six passing ordinary chat turns on backend `4c6abb6d` and frontend `53bbce24`.
- [ ] Make sure that Sparky replies finish and are saved. One turn ended with `script_cleanup_pending` ([draft fix](https://github.com/Bokanovskii/grogu-openclaw/pull/834)).
- [ ] Make sure that the current release uses the intended native route and fallback policy. The latest journey did not establish either.
- [ ] Confirm live deployment of `prepareSdk` ([#830](https://github.com/Bokanovskii/grogu-openclaw/pull/830)) before attributing any latency change to it.
- [x] Record the [native first-turn latency comparison](parity-matrix.md#native-first-turn-latency). Ordinary send p95 fell from 15.1 to 5.4 seconds.
- [ ] Restore Messages access. The connector was unavailable on every surface tested.
- [ ] Sign in to Gmail again. Make sure that reads work after the next restart.
- [ ] Make sure that Calendar reads work. The host includes the feature, but access is not verified.
- [ ] Make sure that a manual automation run leaves the queue and finishes. The run in the latest journey stayed queued.
- [ ] Verify the required schedules, connector reads, and alert delivery on Alcove. Record any outcomes the owner agrees to retire instead of migrating.
- [ ] Finish any test credential rotations listed in the private operator checklist.
- [ ] Agree on a replacement for any Gateway-dependent chat or maintenance that must continue. Obtain explicit owner approval before stopping the Gateway.

See the [parity matrix](parity-matrix.md) for the release evidence.
