# Alcove parity matrix

This matrix records which migration checks passed and which still need proof.

| Capability                                                                                                                                       | Verified on `f04ec623`                                              | Remaining gap                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------- |
| Playwright ([#790](https://github.com/Bokanovskii/grogu-openclaw/pull/790))                                                                      | A live journey clicked a real browser control.                      | The browser activity row still has a generic label. |
| Sparky fallback ([#791](https://github.com/Bokanovskii/grogu-openclaw/pull/791), [#794](https://github.com/Bokanovskii/grogu-openclaw/pull/794)) | A live `rate_limit` triggered fallback to Luna.                     | The saved reply omits the fallback reason.          |
| Model-down warning                                                                                                                               | A live journey showed the warning and switched models with one tap. | This check does not cover scheduled runs.           |

The worker recovered after an ext4 disk outage. The latency changes and boot-time disk check in [#801](https://github.com/Bokanovskii/grogu-openclaw/pull/801) are rolling out. The recovery does not verify the new boot check.

These journeys do not prove that account-specific schedules, connector reads, or alert delivery can replace the personal Gateway. See the [shutdown readiness checklist](shutdown-readiness-checklist.md).
