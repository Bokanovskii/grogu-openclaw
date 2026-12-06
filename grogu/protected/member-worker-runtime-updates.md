# Update Alcove orchestration without rebuilding the VM

Alcove currently ships the session runner and Copilot SDK inside the [worker image](../member-runtime/Dockerfile). A runner change therefore needs a new image and new [installer pins](../deploy/member-worker-install.py). Move those files into a runtime bundle. A runtime bundle is a package of code and locked dependencies. Normal backend releases will carry the bundle. The VM and its worker service will stay running when the bundle changes.

## What runs where

The VM image keeps the operating system, Node, browser, and container isolation. It also keeps the small relay that starts a confined job and checks its bundle. The relay uses a versioned protocol, a fixed entry point, and hard limits. Changes to that boundary still need a substrate release.

The host assembles prompts, advertises tools, selects accounts and models, and authorizes privileged tool calls. It also owns retry rules and per-turn limits inside the relay's hard limits. The bundle contains the SDK session runner, the Copilot SDK and CLI, and their locked dependencies. It runs inside the same confined job as today. It does not replace the host tool broker or run code in the guest relay.

## Admit a bundle

Build the bundle offline for the image's Linux architecture and Node version. The release signer signs a manifest with the bundle hash, byte size, release sequence, and compatible protocol and substrate versions. The guest trusts a public release key pinned in its bootstrap. The signing key does not run on the Gateway or inside the VM.

The host offers the signed manifest at worker boot and again during backend deployment. It uses the existing authenticated control channel, outside chat requests. The guest can reuse a verified bundle with the same hash. On a miss, the host transfers bounded chunks while the worker is idle. The relay checks the signature, compatibility, byte count, and hash before admitting the bundle. It rejects unsafe archive entries and keeps verified files outside member workspaces.

The worker mounts the bundle read-only and starts only the fixed entry point. It prepares the new runner before it publishes readiness. Keep the current warm process alive through the update. At session open, the relay compares the hash in the existing request with its ready pin in memory. It does not read the cache, hash files, or add a round trip. Keep serving the current release until the new one is ready. If neither is ready, report worker unavailability rather than make a chat request wait for a transfer.

An admitted job keeps its bundle hash for its lifetime. The host sends the new pin only after the guest reports readiness on the control channel. A refused bundle never changes the active pin. The guest records the highest accepted release sequence and its hash on the retained disk. To restore an older bundle, the release signer issues a new manifest with a higher sequence and the old hash. The cache keeps only ready or in-use bundles and removes unused staging files. It is not a backup store.

Allow one upload at a time. Limit both transfer size and unpacked size, and keep the guest disk above its free-space floor. If both versions cannot fit, defer the update until jobs finish. If transfer times out or the connection closes, discard the incomplete upload. Cancel jobs through the existing job lifecycle and free their old bundle only after they stop. Do not replay a turn or repeat a privileged call because a bundle update fails.

The member cannot select or upload a bundle. The host still checks current member authority before each privileged operation. The VM keeps its browser and network access. It does not receive the Sparky key, private connector results, or host shell access. Bundle updates do not widen the guest's hard limits.

## Cutover

1. Add an offline bundle build and signed manifest to the backend release. Prove that the same locked SDK and CLI work from the read-only mount.
2. Add bundle admission to the existing relay. Prove two signed bundles with different runner and SDK revisions on one boot. Make sure that new jobs get the new pin. Make sure that an in-flight job keeps the old pin. Test bad signatures, changed bytes, interrupted uploads, incompatible versions, stale releases, and uploads from member jobs.
3. Build and install the final image for this cutover. Switch new jobs to the signed bundle. Record the image digest and guest boot identity. Make sure that both stay the same across the next backend release. Make sure that Copilot turns, browser use, network fetch, and host tool calls still work.

Measure time to first token at the chat entry point before and after cutover. Compare the median (p50) and 95th percentile (p95) on matched new-session and warm continuation runs. Use the same VM, prompts, and controlled provider response so model variance does not hide overhead. Repeat while staging a bundle in the background. Each percentile must increase by no more than 5 ms.

After cutover, change tool lists, prompts, and routing without building an image. Change the SDK or CLI in a bundle if it still fits the substrate contract. For an operating system, browser, or bootstrap update, use one release command to build, prove, pin, and install the image. The command must stop at the existing approval gate before installation. Do not remove the old orchestration route until native replacements pass their own tests.

## Decisions before implementation

1. Name the release signer and choose the build system that holds the key. Decide how the installer introduces a replacement public key.
2. Measure disk use with the browser and two bundle versions. Set the staging limits from those measurements. Raise the disk size for the final image if both versions cannot fit with headroom.
3. Confirm the SDK and CLI package contents for Linux ARM64. Document which changes to Node or native dependencies still need a substrate release.
