# Alcove parity matrix

This matrix records which migration checks passed and which still need proof.

| Capability                                                                                                                                       | Verified on `f04ec623`                                              | Remaining gap                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------- |
| Playwright ([#790](https://github.com/Bokanovskii/grogu-openclaw/pull/790))                                                                      | A live journey clicked a real browser control.                      | The browser activity row still has a generic label. |
| Sparky fallback ([#791](https://github.com/Bokanovskii/grogu-openclaw/pull/791), [#794](https://github.com/Bokanovskii/grogu-openclaw/pull/794)) | A live `rate_limit` triggered fallback to Luna.                     | The saved reply omits the fallback reason.          |
| Model-down warning                                                                                                                               | A live journey showed the warning and switched models with one tap. | This check does not cover scheduled runs.           |

The worker recovered after an ext4 disk outage. [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) went live at 21:08 PT on December 5 (`1d9163dc`). The automatic disk check reported `REPAIRED` on its first boot.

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
