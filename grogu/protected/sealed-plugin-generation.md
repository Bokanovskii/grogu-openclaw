# Sealed plugin generation release procedure

This procedure defines the release owner’s handoff for a future sealed plugin
generation. The current runtime still uses its verified capture path. Do not
install an `active.json` pointer until the producer and loader are qualified
together.

## Prepare before downtime

Run the existing fixed `ai.grogu.protected-release` helper. Keep its release
lock. Prepare the backend candidate while the previous listener serves.

1. Check the reviewed archive digest and install its frozen dependencies with
   scripts disabled, as the current helper does.
2. Materialize the exact plugin sources the candidate will admit. Run candidate
   code as the service account, not as root. Capture data only. Do not serialize
   executable callbacks, credentials, config contents, or transcript state.
3. Give the privileged staging step the staged tree and a manifest authenticated
   independently of the service account. The reviewed release artifact must
   bind the complete payload and module mappings, or the release owner must
   verify them directly against independently verified build inputs. A manifest
   supplied only by the service account is not proof of provenance.
   The manifest must name every admitted payload path and its content identity.
   Keep source and destination mappings relative to the installed release and
   generation. Do not retain paths into a temporary worktree.
4. Copy accepted entries into a new root-owned directory outside the service
   home. Do not adopt a service-owned inode or trust a digest from that user.
   Verify each copied file and mapping against the authenticated manifest. Reject unsafe paths, writable
   ACLs, and links or native references that escape the sealed generation.
5. Seal the tree and the manifest against writes by the runtime user. Compute
   the manifest digest from the root-owned bytes. Bind it to the exact release
   source and transport digest, configuration digest, dependency digest, Node
   version, platform, and architecture. Use those facts to name the generation.

The root parent and its ancestors must not be writable by the runtime user.
Stage under a unique name. Do not replace the active pointer during preparation.
If preparation fails, retire only the staging owned by that attempt.

The loader already shares core-bundled modules without copying their source.
Start with the configured protected plugins, which take the isolated capture
path. On the MacBook, attachment tools, automation authoring, browser, files,
and scripts each made a deferred dependency capture with roughly 3,000–3,700
path entries. This repeated during the configured publication and each of the
three model warm-ups. These are capture path entries, not distinct source files.
The loader must reuse their byte trees without merging their tool registrations
or changing which turn owns a callback. Leave other plugin origins on the
current path.

## Activate and settle

1. Begin normal maintenance only after the release and sealed generation are
   prepared. Keep the existing listener drain and state-admission checks.
2. Promote the backend and publish its matching root-owned `active.json` by an
   atomic rename. Never repoint an older release at a new generation.
3. The runtime verifies the pointer’s provenance and the sealed manifest. A
   missing, unsafe, or mismatched seal uses the existing checked capture path.
   A sealed lookup that lacks a required input must not write into the tree.
4. After readiness, check that the runtime admitted and used the generation.
   A fast check without reuse does not prove a faster startup. Record the
   previous and new `/healthz` timings, plus the longest local response during
   any deferred model preparation.
5. On rollback, restore only the predecessor’s matching pointer. Retain the
   current and rollback generations while either is eligible. Remove settled
   older generations through the same root owner. Do not remove a pending
   generation or one an active process still owns.

Keep the slow path available on older releases and on any unqualified platform.
This procedure does not enable a new release command or change the live host.
