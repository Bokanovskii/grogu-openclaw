# Disposable member worker proofs

Use [fresh Mac setup](setup.md#build-the-guest-files) to build and qualify
guest media. Use [worker installation](member-worker-installation.md) for an
installed service. A disposable proof does not authorize installation.

## Build a release candidate

Use the input archive and recipe from the setup guide. On an installed
host, use the [candidate proof account and lease](release-verification.md#candidate-proof-lane).
Pass only reviewed inputs to that account. Do not mount an installed disk or
copy service configuration into the stage. Make sure that the tunnel is ready.

Set `STAGE` to a fresh private path. Prepare the base files and signed
launcher as shown in setup. Then prepare runtime media:

```sh
python3 -B -I -S grogu/deploy/member-worker-media.py "$STAGE" runtime \
  --inputs "$INPUTS" --inputs-sha256 "$INPUTS_SHA256" --recipe "$RECIPE"
python3 -B -I grogu/deploy/proof/member-worker-runtime.py "$STAGE" --native-sha256 "$NATIVE_SHA256"
```

Set `NATIVE_SHA256` to the independently admitted hash of the signed launcher.
The driver checks service health before, during, and after the build. If
shutdown is uncertain, keep custody of the stage until the launcher stops.
Use the direct build in setup if no service is installed.

## Prepare relay proof media

Use the same reviewed OCI archive and hashes as the image `proof` operation.
Select `relay-proof` in the media producer and the launcher. The producer
also admits the exact relay files from a pinned source revision. The guest
checks the files again before it runs the proof.

Use the reviewed checkout for that proof variant. Its `member_worker_resources.py`
must match the digest in the selected relay source pins. The current setup
checkout matches the owner service pins, not the historical relay proof pins.

For the fixed SDK fixture, pass `--copilot-control-proof` to both commands.
For the separate browser variant, pass `--browser-proof-artifact` to the
media producer. Supply the exact artifact for that producer revision.
The media producer owns its hash and size. Other operations refuse the option.
The [proof harness](member-worker-relay.md#finite-maintained-browser-proof)
owns the browser fixture. Neither variant changes service media.

The [relay guide](member-worker-relay.md) explains how the worker isolates
jobs and controls their access to files, processes, and the network.
The [network guide](member-network/README.md) owns network admission and
its proof requirements.
