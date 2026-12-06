# Alcove parity matrix

This matrix records which migration checks passed and which still need proof.

| Capability                                                                                                                                       | Verified on `f04ec623`                                              | Remaining gap                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------- |
| Playwright ([#790](https://github.com/Bokanovskii/grogu-openclaw/pull/790))                                                                      | A live journey clicked a real browser control.                      | The browser activity row still has a generic label. |
| Sparky fallback ([#791](https://github.com/Bokanovskii/grogu-openclaw/pull/791), [#794](https://github.com/Bokanovskii/grogu-openclaw/pull/794)) | A live `rate_limit` triggered fallback to Luna.                     | The saved reply omits the fallback reason.          |
| Model-down warning                                                                                                                               | A live journey showed the warning and switched models with one tap. | This check does not cover scheduled runs.           |

The worker recovered after an ext4 disk outage. [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) went live at 21:08 PT on December 5 (`1d9163dc`). The automatic disk check reported `REPAIRED` on its first boot. Results from the 10-run latency test are pending.

These journeys do not prove that account-specific schedules, connector reads, or alert delivery can replace the personal Gateway. See the [shutdown readiness checklist](shutdown-readiness-checklist.md).
