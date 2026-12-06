# Personal Gateway shutdown readiness

Keep the personal Gateway on until the owner approves shutdown. A passing chat journey does not by itself establish migration readiness.

- [x] On `f04ec623`, complete a real browser click, a live Sparky-to-Luna fallback, and a one-tap model switch from the warning.
- [ ] Verify that saved replies show fallback attribution and browser rows show the click target after reload. The fixes shipped, but deployment is not proof.
- [x] Confirm [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) is live (`1d9163dc`, 21:08 PT on December 5). The automatic disk check reported `REPAIRED` on its first boot.
- [x] Record the [10-run latency comparison](parity-matrix.md#latency-before-and-after-the-release). Both Main send figures fell. One local warm-up stall raised ordinary chat send p95 to 20.8 seconds.
- [x] Record six passing ordinary chat turns on backend `4c6abb6d` and frontend `53bbce24`.
- [x] Record native chat recovery after the guest disk filled.
- [x] Record backend `0e6f084a` as live. It includes script output in the live tool row, the Main alert filter, and support for larger `web_fetch` response headers.
- [x] Record that backend `e9be38b0` introduced Copilot token alert persistence and frontend `b05ac097` shipped the inactive chat warm-up client.
- [x] Verify live on `beaabddc` that the script tool row keeps stdout and exit status after the chat reopens.
- [x] Verify live on `beaabddc` that the Main alert filter hides internal run details. The required schedules and their alert delivery still need separate proof.
- [ ] Make sure that `web_fetch` succeeds on Yahoo. The larger-header fix is live, but Yahoo is unverified.
- [x] Record elastic worker memory on live backend `fb926979`.
- [x] Record all four passing browser checks. Composer focus starts warm-up, opening a chat alone does not, and the first send in a new chat can claim a ready session.
- [x] Record Luna new-chat timings on the earlier `ff7d3849` release. The post-cutover Chromium and WebKit checks passed at both widths.
- [x] Record the platform checks and Luna Medium smoke on `14b88356` with frontend `b05ac097` and worker `d45dcc00`. The reply saved, and a read after deletion confirmed the chat was gone.
- [x] Record four passing live browser cases on `14b88356` and `b05ac097`. Saved replies and script output survived reload. The automation view used synthetic data.
- [x] Record the traced recovery smoke and four passing browser cases on `e6e2f69e` with worker `4977a789` and frontend `b05ac097`. The automation view used synthetic data.
- [x] Record disposable same-disk proof of two guest-coordinated balloon shrinks and resident readiness. The 10 live existing-chat turns saved their replies but did not claim resident sessions.
- [ ] Qualify new-chat latency. The rerun failed before workspace or SDK readiness, with no confirmed warm claim and no p95. Existing-chat timing has no valid matched live baseline.
- [ ] Use a matched comparison before attributing any first-turn speedup to warm-up.
- [x] Record the verified Automations UI and the successful manual run. The run left the queue after 779 ms and saved a native Luna reply without fallback.
- [ ] Make sure that Sparky replies finish and are saved when worker cleanup is pending. The fix shipped with the current backend.
- [ ] Find why the Sparky GitHub turn fell back to another model. Verify GitHub tool use on Sparky without fallback.
- [ ] Measure current latency before attributing any change to `prepareSdk`. The current backend includes the feature.
- [x] Record the [native first-turn latency comparison](parity-matrix.md#native-first-turn-latency). Ordinary send p95 fell from 15.1 to 5.4 seconds.
- [ ] After installing the updated Messages reader launcher, grant Full Disk Access once more. Make sure that Messages reads work.
- [ ] Sign in to Gmail again. Make sure that reads work after the next restart.
- [ ] Make sure that Calendar reads work. The host includes the feature, but access is not verified.
- [ ] Verify the required schedules, connector reads, and alert delivery on Alcove. Record any outcomes the owner agrees to retire instead of migrating.
- [ ] Finish any test credential rotations listed in the private operator checklist.
- [ ] Agree on a replacement for any Gateway-dependent chat or maintenance that must continue. Obtain explicit owner approval before stopping the Gateway.

See the [parity matrix](parity-matrix.md) for the release evidence.
