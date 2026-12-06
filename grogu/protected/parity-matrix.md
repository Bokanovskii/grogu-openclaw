# Alcove parity matrix

This matrix records which migration checks passed and which still need proof.

| Capability                                                                                                                                       | Verified on `f04ec623`                                              | Remaining gap                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Playwright ([#790](https://github.com/Bokanovskii/grogu-openclaw/pull/790))                                                                      | A live journey clicked a real browser control.                      | Browser target text shipped later. Check it live and after reload. |
| Sparky fallback ([#791](https://github.com/Bokanovskii/grogu-openclaw/pull/791), [#794](https://github.com/Bokanovskii/grogu-openclaw/pull/794)) | A live `rate_limit` triggered fallback to Luna.                     | A saved-reply fix shipped later. Check attribution after reload.   |
| Model-down warning                                                                                                                               | A live journey showed the warning and switched models with one tap. | This check does not cover scheduled runs.                          |

The worker recovered after an ext4 disk outage. [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) went live at 21:08 PT on December 5 (`1d9163dc`). The automatic disk check reported `REPAIRED` on its first boot.

## Current release and recovery

Backend `e6e2f69e`, worker `4977a789`, and frontend `b05ac097` are live. A traced chat recovery smoke test saved its reply. The versioned delete returned HTTP 200, and the exact chat read returned HTTP 404. First paint was 10,888 ms in that single run, not a latency benchmark.

In the disposable same-disk test, the guest coordinated two balloon shrinks and reached resident readiness. In a separate live test, 10 of 10 existing-chat replies saved and the test chats were cleaned up. Open p50/p95 was 110/216 ms. First-paint p50/p95 was 4,513/5,382 ms. None of the 10 turns claimed a resident session because the first-turn transcript recorder prevented parking. There is no valid matched live baseline.

All four Chromium and WebKit journey cases passed on this release. The script result persisted, and both versioned deletes returned HTTP 200 with exact reads returning HTTP 404. The automation view used synthetic data, not a live scheduled run.

The cause of the earlier guest death and the exact reason for the fast refusal remain unknown. In the new-chat rerun, the warm request returned HTTP 204. The first Send then failed with `operation_failed` after `nativeHotMissPending`, before workspace or SDK readiness. During that fallback, worker PID `20649` exited with status `124` at `18:04:27.220997Z`: `Guest connection deadline expired.` This identifies where the fallback failed, not why the guest stopped accepting connections.

No warm session claim was confirmed, and there was no p95. The versioned fixture delete returned HTTP 200, and its exact read returned HTTP 404 (receipt `503b33d9`). An earlier launcher failure sent no request.

On the earlier `14b88356` release with worker `d45dcc00`, one Luna Medium smoke test saved a complete reply. A versioned delete returned HTTP 200, and the exact read returned HTTP 404. First paint was 11,098 ms.

On `14b88356` and `b05ac097`, all four Chromium and WebKit journey cases passed from 17:04:13 to 17:04:58 UTC. All four exact replies survived reload. WebKit at 390 pixels also showed script stdout and exit status 0 after reload. The automation view used synthetic data. Both versioned deletes returned HTTP 200, and exact reads returned HTTP 404. No case retried, fell back, or hit an active route failure.

The separate `14b88356` latency run completed 8 of 10 planned samples. Seven used a prepared session. One warm request returned HTTP 204 without a worker lease ([#903](https://github.com/Bokanovskii/grogu-openclaw/pull/903)). No completed sample exceeded 5,036 ms. All eight replies saved and their test chats were cleaned up. The incomplete run does not yield a valid p95.

On the earlier `ff7d3849` cutover with the qualified 512 MiB worker, all four browser checks passed: Chromium and WebKit at 390 and 1280 pixels. On Luna, new-chat open took 39 ms at p50 and 55 ms at p95. Time to first text was 3,432 ms at p50 and 4,886 ms at p95. These figures do not measure a warm-up speedup or qualify the current release.

In that earlier release, a Sparky turn that requested GitHub tools fell back to another model. That turn does not verify GitHub tools on Sparky.

Native scripts passed live verification. The tool row shows stdout and exit status ([#872](https://github.com/Bokanovskii/grogu-openclaw/pull/872)) and keeps them when the chat reopens ([#877](https://github.com/Bokanovskii/grogu-openclaw/pull/877)).

The Main alert filter passed live verification. It removes internal automation run details from new alerts ([#873](https://github.com/Bokanovskii/grogu-openclaw/pull/873)) and when saved alerts load ([#876](https://github.com/Bokanovskii/grogu-openclaw/pull/876)). Delivery from the required schedules still needs separate proof.

[#874](https://github.com/Bokanovskii/grogu-openclaw/pull/874) lets `web_fetch` accept larger HTTP/1 response headers. Yahoo `web_fetch` remains unverified.

Elastic worker memory is live. The scheduler adjusts memory in response to measured pressure and throttles only during contention ([#867](https://github.com/Bokanovskii/grogu-openclaw/pull/867), [#869](https://github.com/Bokanovskii/grogu-openclaw/pull/869), [#871](https://github.com/Bokanovskii/grogu-openclaw/pull/871)).

All four live browser checks passed. Focusing the composer starts warm-up. Opening a chat alone does not. The first send in a new chat can claim a ready warm session ([#864](https://github.com/Bokanovskii/grogu-openclaw/pull/864), [#880](https://github.com/Bokanovskii/grogu-openclaw/pull/880), [#884](https://github.com/Bokanovskii/grogu-openclaw/pull/884)). This verifies the behavior, not a latency improvement.

The release also waits for an available guest control handler ([#878](https://github.com/Bokanovskii/grogu-openclaw/pull/878)) and saves the reason when a worker refuses a turn ([#883](https://github.com/Bokanovskii/grogu-openclaw/pull/883)).

The live Automations UI omits the “Last run” line and shows a repeat icon in the editor header. At 01:12 PT, a manual run left the queue after 779 ms and succeeded within 9.8 seconds. Native Luna saved its reply without fallback. This does not prove scheduled runs or alert delivery.

The Copilot personal access token form is at `/settings/models/github-copilot`. Token expiry alerts link directly to that page. The backend now stores alert records across restarts ([#860](https://github.com/Bokanovskii/grogu-openclaw/pull/860)).

Messages lost access because the ad-hoc signature tied its Full Disk Access grant to an old code hash (`cdhash`). [#850](https://github.com/Bokanovskii/grogu-openclaw/pull/850) gives the launcher a stable signing identity (designated requirement). After installing that launcher, the owner must grant Full Disk Access once more. A successful Messages read remains unverified.

Playwright starts on first use in [#852](https://github.com/Bokanovskii/grogu-openclaw/pull/852). [#854](https://github.com/Bokanovskii/grogu-openclaw/pull/854) retains eligible SDK chats across idle worker exits. The backend includes the qualified worker media pins ([#859](https://github.com/Bokanovskii/grogu-openclaw/pull/859)), but this refresh does not verify the running worker or either behavior.

- [#834](https://github.com/Bokanovskii/grogu-openclaw/pull/834) preserves complete replies when worker cleanup is pending. Retest the Sparky case on this release.
- [#836](https://github.com/Bokanovskii/grogu-openclaw/pull/836) fails runs that stall before starting.
- [#838](https://github.com/Bokanovskii/grogu-openclaw/pull/838) logs the stage of connector read failures without logging private content. It does not restore connector access.

The current backend includes Copilot token entry and expiry alerts ([#839](https://github.com/Bokanovskii/grogu-openclaw/pull/839)), guest disk-full recovery source ([#840](https://github.com/Bokanovskii/grogu-openclaw/pull/840)), GitHub login on Copilot accounts ([#841](https://github.com/Bokanovskii/grogu-openclaw/pull/841)), and the host free-space check for fresh worker disks ([#842](https://github.com/Bokanovskii/grogu-openclaw/pull/842)). The release does not prove a fresh install or repeat disk-full recovery.

## Earlier live journey

The journey used backend `4c6abb6d` and live frontend `53bbce24` ([Bokanovskii/Alcove#441](https://github.com/Bokanovskii/Alcove/pull/441) through [Bokanovskii/Alcove#444](https://github.com/Bokanovskii/Alcove/pull/444)).

| Capability    | Observed result                                        | Remaining gap                                                                                        |
| ------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Ordinary chat | Six turns passed.                                      | One Sparky turn ended with `script_cleanup_pending`. The fix shipped, but still needs a live retest. |
| Messages      | The connector was unavailable on every surface tested. | Make sure that Messages reads work on the required surfaces.                                         |
| Gmail         | The connection requires a new sign-in.                 | Make sure that Gmail reads work after sign-in and after a restart.                                   |
| Automations   | One manual run stayed queued.                          | A later manual run passed. Scheduled runs and eligible Main delivery still need proof.               |

The backend includes support for reading all calendars that macOS grants ([#827](https://github.com/Bokanovskii/grogu-openclaw/pull/827)). Calendar access and delivery remain unverified.

## Native chat release

The current backend includes the native routing and worker changes in [#828](https://github.com/Bokanovskii/grogu-openclaw/pull/828) and [#829](https://github.com/Bokanovskii/grogu-openclaw/pull/829). Native chat resumed after recovery. The current fallback policy remains unverified.

The current backend includes `prepareSdk` ([#830](https://github.com/Bokanovskii/grogu-openclaw/pull/830)) and admits the worker with SDK timing ([#837](https://github.com/Bokanovskii/grogu-openclaw/pull/837)). No new timing comparison is recorded here.

Main moved to the shared native chat route in [#806](https://github.com/Bokanovskii/grogu-openclaw/pull/806). Messages and Gmail tools shipped in owner chats in [#809](https://github.com/Bokanovskii/grogu-openclaw/pull/809). Tool availability does not prove that the connectors can read live data.

The first native turn reuses the startup runtime ([#810](https://github.com/Bokanovskii/grogu-openclaw/pull/810)). The live worker media `d8819ea5` has clean guest shutdown and browser target text. The frontend shows a Sparky busy note ([Bokanovskii/Alcove#438](https://github.com/Bokanovskii/Alcove/pull/438)).

### Native first-turn latency

The comparison uses the first 10 samples per route on each backend, from `7ab2cbbe` to `7dcbc134`. Both used the same F35 frontend and worker, Chromium at 1280 × 844, and Luna at medium reasoning. Prompts were synthetic. Replies used no tools or fallback.

| Measure                                  | Before p50 / p95 (ms) | After p50 / p95 (ms) |
| ---------------------------------------- | --------------------: | -------------------: |
| Ordinary chat history open               |               83 / 99 |             98 / 113 |
| Ordinary chat send to first visible text |        5,299 / 15,067 |        5,249 / 5,417 |
| Main history open                        |             295 / 348 |            284 / 388 |
| Main send to first visible text          |         4,898 / 6,598 |        5,067 / 6,005 |

Ordinary send p95 fell from 15.1 to 5.4 seconds. Main send p95 fell, but its median rose. These measurements do not cover connector reads or browser actions.

## Latency before and after the release

Each comparison uses 10 runs. Values are p50 (median) and p95 (95th percentile) in milliseconds.

| Measure            | Before p50 / p95 | After p50 / p95 |
| ------------------ | ---------------: | --------------: |
| Ordinary chat open |         98 / 230 |        98 / 216 |
| Ordinary chat send |    5,099 / 5,701 |  5,299 / 20,799 |
| Main open          |        335 / 521 |       323 / 582 |
| Main send          |    3,049 / 3,918 |   2,748 / 3,254 |

One first send after the release stalled during local warm-up and drove the ordinary chat send p95 to 20.8 seconds. The other nine sends took 4.8 to 5.9 seconds. All replies came from Luna without fallback.

These journeys do not prove that account-specific schedules, connector reads, or alert delivery can replace the personal Gateway. See the [shutdown readiness checklist](shutdown-readiness-checklist.md).
