# Update Alcove orchestration without rebuilding the VM

Alcove currently ships the session runner and Copilot SDK inside the [worker image](../member-runtime/Dockerfile). A runner change therefore needs a new image and new [installer pins](../deploy/member-worker-install.py). Move those files into a runtime bundle. A runtime bundle is a package of code and locked dependencies. Normal backend releases will carry the bundle. The VM and its worker service will stay running when the bundle changes.

## What runs where

The VM image keeps the operating system, Node, browser, and container isolation. It also keeps the small relay that starts a confined job and checks its bundle. The relay uses a versioned protocol, a fixed entry point, and hard limits. Changes to that boundary still need a substrate release.

The host assembles prompts, advertises tools, selects accounts and models, and authorizes privileged tool calls. It also owns retry rules and per-turn limits inside the relay's hard limits. The bundle contains the session runner, the Linux ARM64 Copilot SDK and CLI, and their locked dependencies, including native binaries. If a dependency must stay in the image, keep and pin only that dependency there. The bundle runs inside the same confined job as today. It does not replace the host tool broker or run code in the guest relay.

## Admit a bundle

Build the bundle offline for Linux ARM64 and the image's Node version. Carry its exact SHA-256 hash in the existing trusted host boot and session configuration. Use the existing [authenticated control channel](member-worker-relay.md#trusted-per-boot-adapter) to set the expected hash at boot and update it during deploy. Do not accept a hash from the upload or a member job as authority. This design adds no signing key or separate bundle signature.

The host stages the bundle at worker boot and again during backend deployment, outside chat requests. The guest can reuse a cached bundle after checking it against the expected hash. On a miss, the host transfers bounded chunks while the worker is idle. The relay checks protocol and substrate compatibility, byte count, and the hash before admitting the bundle. It rejects unsafe archive entries and keeps verified files outside member workspaces.

The worker mounts the bundle read-only and starts only the fixed entry point. It prepares the new runner before it publishes readiness. Keep the current warm process alive through the update. At session open, the relay compares the hash in the existing request with its ready pin in memory. It does not read the cache, hash files, or add a round trip. Keep serving the current release until the new one is ready. If neither is ready, report worker unavailability rather than make a chat request wait for a transfer.

An admitted job keeps its bundle hash for its lifetime. After the guest reports readiness on the control channel, the host uses the new pin for new sessions. A refused bundle never changes the active pin. To roll back, restore the previous hash through the same trusted host configuration.

Keep at most two admitted bundles on disk: current and previous. Remove older bundles and incomplete uploads at boot. Do not stage a third version while a job still uses the previous one. Allow one upload at a time and limit its transfer size and unpacked size. Measure and document the bundle sizes and the fixed free-space margin. If staging falls below the margin, reject the update and keep serving the current bundle.

If transfer times out or the connection closes, discard the incomplete upload. Use the existing job lifecycle to cancel jobs. Do not remove their bundle until they stop. Do not replay a turn or repeat a privileged call because a bundle update fails.

The member cannot select or upload a bundle. The host still checks current member authority before each privileged operation. The VM keeps its browser and network access. It does not receive the Sparky key, private connector results, or host shell access. Bundle updates do not widen the guest's hard limits.

## Cutover

1. Add an offline bundle build and exact hash to the backend release. Make sure that the locked SDK and CLI work from the read-only mount.
2. Add bundle admission to the existing relay. Use two bundles with different runner and SDK revisions on one boot. Make sure that new jobs get the new pin. Make sure that an in-flight job keeps the old pin. Test changed bytes, interrupted uploads, incompatible versions, low disk space, and uploads from member jobs.
3. Build and install the final image for this cutover. Switch new jobs to the hash-pinned bundle. Record the image digest and guest boot identity. Make sure that both stay the same across the next backend release. Make sure that Copilot turns, browser use, network fetch, and host tool calls still work.

Measure time to first token at the chat entry point before and after cutover. Compare the median (p50) and 95th percentile (p95) on matched new-session and warm continuation runs. Use the same VM, prompts, and controlled provider response so model variance does not hide overhead. Repeat while staging a bundle in the background and report the measured values. Keep overhead as close to zero as practical. At p95, an increase above 150 ms blocks cutover.

After cutover, change tool lists, prompts, and routing without building an image. Change the SDK or CLI in a bundle if it still fits the substrate contract. For an operating system, browser, or bootstrap update, use one release command to build, prove, pin, and install the image. The command must stop at the existing approval gate before installation. Do not remove the old orchestration route until native replacements pass their own tests.
