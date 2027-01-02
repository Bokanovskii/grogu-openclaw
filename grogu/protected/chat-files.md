---
summary: "Find artifacts, attachments, and quota behavior."
doc-schema-version: 1
read_when:
  - "Find artifacts, attachments, and quota behavior."
title: "Chat files and storage limits"
---

# Chat files and storage limits

[Protected runtime index](README.md)

### Independent files and retained artifacts

The `/me` response reports `capabilities.files`
and `capabilities.artifactRetention`. Clients without a supporting backend
must show these actions as unavailable.

`/artifacts` returns member-owned artifacts with stable IDs,
versions, `chatIds`, and optional source information. Files add `name` and `size`.
Widgets add `title` and `widgetId`. A file or widget can have no chat reference.
Pages contain at most 100 entries. Their order uses artifact update time and ID.

The plugin-backed `file` tool supports `list`, `read`, `create`, `update`,
`rename`, `attach`, `detach`, and `delete`. It accepts no host path, member
selector, target chat ID, URL, or execution argument. The server binds its member,
chat, and run authority. A requested script file does not authorize execution.
Create files for durable deliverables that the member requests or that a
bundled plugin skill defines as the final output of the requested task.
Internal work stays internal.
Recurring reports create separate final files instead of replacing earlier reports.

With a compatible native SDK worker, `open_workspace_file` copies a saved file
into the current workspace. It returns the relative path, ID, name, and version,
not the bytes. Edit the workspace copy. Then call `publish_workspace_file` with
its path, filename, ID, and `expectedVersion`. The update keeps the file's ID,
links, sharing, and chat attachments. The chat receives the new file version.
If the version is stale, the update fails before any write.

To create a separate file, omit the ID and version. The tool attaches new files
by default. If this chat already has a file with that name, the tool returns
the current ID and version without reading the workspace file. Use those values
to update it, or use another name for a separate file. Workspace transfers
accept files up to 8 MiB. Publication accepts unchanged regular files, not links.
If publication cannot read a file, it says why. If a workspace path is missing
or invalid, use `view` on `.` to find the correct relative path. For a saved
file, use the path returned by `open_workspace_file`.
The bytes do not pass through the model. The transfer does not lock other chats.
After the transfer, the publisher checks the name and version again before it saves.

Native Copilot chats can generate images if their Copilot account has access
to the SDK's image model. The worker attaches each complete generated image
through the same file publisher. The chat card and download use a short name,
such as `generated-image-18fe0ac4.png`. The chat keeps the file when you reopen it.
Sparky and other bring-your-own-key chats do not offer native image generation.

Creation accepts a filename that starts with a letter or digit and contains only
ASCII letters, digits, dots, dashes, and underscores, plus content encoded as
`utf8` or canonical `base64`. The `file` tool also accepts `utf-8` and `UTF-8`
for text; the HTTP action schema is unchanged.
`attachToChat` defaults to true on creation. Update replaces all bytes without
changing the name or chat references. The tools accept the current `filename`
and `attachToChat: true` if the file is already attached here. Use rename,
attach, or detach for real changes. Viewers cannot replace shared files.
Changes to an existing artifact require its ID and
`expectedVersion`. A stale version
fails without changes. Attach and detach affect only the bound current chat.
Read returns exact base64 bytes, the file version, and an explicit continuation.
Its 256 KiB read limit is a transport bound, not a stored-file ceiling.
Raw file actions cannot edit widget content.
The client can use the same actions at `POST /chats/:id/files`.
Owner `DELETE /artifacts/:id` deletes a file or widget and all its references.
It requires `If-Match` with the current artifact metadata version.
The immutable widget viewer version does not authorize deletion.
HTTP requests retain the existing 48,000-byte JSON transport limit.
Larger requests fail explicitly. The artifact owner has no per-file storage ceiling.

The authenticated owner can read metadata at `/artifacts/:id`, download a file
at `/artifacts/:id/download`, and view a widget at `/artifacts/:id/widget`.
These routes do not require a live source chat. Downloads accept `If-Match`,
return an ETag, and stream version-pinned reads. Widget viewing keeps the existing
HTML limit and sandbox contract. Saved file references appear in
messages and `file` stream events. Saving alone does not complete
a reply. A failed reply publication does not delete a committed file.
Completed native replies keep their saved file cards when reopened, including
replies stored in Main's SDK journal.

Shared routes use `/shared/chats/:owner/:chat/artifacts/:id` with optional
`/download` or `/widget`. They require a surviving chat grant and a current
artifact reference to that chat. Shared metadata exposes no other chat references
or private source identifiers. Standalone artifacts are private by default.
Detaching a file or keeping it after chat deletion does not turn off its file link.
Deleted-chat grants and aliases never authorize shared reads of retained content.

`GET /chats/:id/delete-preview` returns the
parent and side-chat versions, an opaque preview version, and affected counts.
The delete body selects `artifactRetention: "retain"` or `"delete-exclusive"`.
The exclusive choice requires `expectedPreviewVersion`. It deletes only artifacts
referenced exclusively by the confirmed chat set. Artifacts used by surviving
chats and already standalone artifacts remain. Legacy deletion safely retains.
The native lifecycle fence checks all selected chat versions before cleanup.

Existing retained files and complete widget directories move through an encrypted
canonical journal. Their private aliases remain valid. Ownership is published
only after the bytes exist at the new location. Interrupted moves resume from
that journal. Incomplete file replacements roll back without replacing valid bytes.
This migration uses no backup, sidecar registry, hidden chat, or new scheduler.
Canonical migration completion survives restarts and empty libraries.
Later fetched working files do not become artifacts through another migration.
Native tools place new fetched content under the chat's `working/web-fetch`
directory. This keeps isolated work out of legacy artifact discovery even before
the member's first migration. Widgets keep their existing publication path.
Input attachments remain chat-owned. Migration does not promote them into
independent artifacts. Their existing input limits and guarded download routes remain.
The completion marker contains no file or transcript content. It remains with
the canonical profile after member removal, so readmission does not promote
internal working files. Its metadata overhead remains in storage accounting.
Member removal retires independent artifacts after its writer fence settles.
Automation run-chat retirement retains requested outputs.

Ordinary member agents can use their library. Isolated runs and delegated file
grants reach only current-run artifacts, including their own standalone creations.
Existing chats receive the shared file guidance on their next turn without a
transcript rewrite or model change.

### Artifact listing and file views

Alcove saves new visual deliverables as HTML files, not inline widgets. Existing
widget replies still render, including tool-only replies completed by a saved
receipt and any closing note recorded with that receipt.

`GET /api/protected/v1/artifacts` lists saved widgets, fetched files, and
generated files for the signed-in member. Send the current profile ID in
`X-Grogu-Profile`. Each page contains at most 100 entries and an optional
`nextCursor`. Pass that value as `cursor` to read the next page. Entries use the
contract described in
[Independent files and retained artifacts](#independent-files-and-retained-artifacts).
Chat messages can still reference files through
`GET /api/protected/v1/files/:id` and widgets through
`GET /api/protected/v1/chats/:chatId/widgets/:id`. These routes check chat
ownership again. File responses are downloads, not HTML pages.

Open `/files/` to browse saved files. A chat folder uses its chat ID and shows its
title in the list. The `saved/` folder holds files without a chat, including files
kept after chat deletion. Every listing links directly to `/files/<artifact-id>`.
The link stays the same if you rename the file, attach it to another chat, or
delete a chat and keep its files. You can open a file if you own it, if its
owner shares the file with members who have the link, or if you have access to
a shared chat that contains the file.

`/me` reports `capabilities.artifactSharing: true` when file sharing is
available. Use `GET /api/protected/v1/artifacts/:id/share` to read the setting.
Use `PUT` to turn it on and `DELETE` to turn it off. All three return
`{ "shared": boolean, "path": "/files/<artifact-id>" }`. The owner must send
`X-Grogu-Profile`. Requests for files that do not exist or belong to someone
else return `404`. Widgets have no file page, so hide the file share action
for widgets.

The link gives signed-in members read-only access to that file. It gives no
access to chat titles, chats, other files, listings, or owner API routes.
It follows new versions of the same file. Turning sharing off, deleting the
file, or removing its owner ends access through the file share setting.
Separate shared-chat access stays in effect. Alcove does not keep a viewer list
for these links.

Set `filesOrigin` to the installation's HTTPS file origin to open the same paths on
a second host. A link to the app host stays inside the installed iPhone app,
with no close button. Use one files host, not one host per chat. `/me` advertises
it as `capabilities.filesOrigin`. This host serves only `/files/`, not the app
or API. Use a proxied `files` CNAME pointing
to the existing tunnel, route that exact hostname to the existing protected
entry without rewriting `Host`, and add it to the existing Access app without
changing the audience. An Access logout can still sign out both hosts.
Cloudflare Access handles sign-in before the request reaches Alcove. It must
return the browser to the original `/files/<artifact-id>` URL after sign-in.
Alcove serves that path directly and does not redirect to the app home.

File pages accept `GET` and `HEAD` after checking identity and file access.
They do not require a particular Origin or browser navigation header. File
page errors show a short message instead of JSON.

The browser opens files inline where it supports the format. When you visit a
text file, the file page wraps the text to fit the screen. It renders Markdown
files up to 256 KiB without scripts or remote images. Use Download to save the
original file. Direct fetches, `HEAD`, and byte range requests still use the
original bytes and type. Byte ranges support media seeking. Listings prohibit
scripts and forms without sandboxing downloads.
HTML, SVG, XML, and unknown file types use a sandbox that gives them no access to
Alcove's origin or storage. Keep the sandbox on the second host too. The hosts
share a parent domain, so a page without the sandbox can set cookies that break
Alcove sign-in. Pages can load remote resources and open links.
The API rejects requests from the sandbox's opaque origin, so these pages do not
need a blanket network block to protect Alcove data. Remote sites can still receive
data that the saved page sends them. Known inert formats such as PDF and video
omit the sandbox so native browser viewers can open them. No file can be framed.

`GET /api/protected/v1/chats/:chatId/artifacts` returns the same page shape for
one chat. It needs `X-Grogu-Profile`, returns the same 404 as the chat for a
foreign or missing chat. `GET /shared/chats/:owner/:chat/artifacts`
returns entries with `version` too, under the existing shared-chat checks.

### Chat attachments

`/me` includes
`capabilities.attachments`: `maxAttachments`, `maxTotalBytes`, `maxFileBytes`,
`maxImageBytes`, `maxRequestBytes`, `imageMimeTypes`, and `documentMimeTypes`.
The protected default is ten files, up to 95 MB per file and per message.
`maxRequestBytes` includes 128 KiB for the multipart envelope and turn
metadata. Smaller configured file budgets reduce these limits. Uploads count
against storage quotas and the disk floor, not the turn's generated-write
budget. Model images have a separate 16 MiB per-image and 24 MiB batch limit.
Each image must decode to at most 50 million pixels.

The fixed and account-discovered model lists include
`attachments: {inputs, maxImages}`. Input support comes from the configured
or account-reported model definition. Sparky accepts at most two current
images; other image-capable models accept up to the ten-item protected ceiling.
Text-only models report zero images but can use the protected document reader.
Sparky's provider projection removes older images when necessary to stay within
two images. It never rewrites saved messages or removes their attachments.

Keep drafts in the client tab until sending. There is no public upload or
durable staging route. Send an ordered batch on the existing
`POST /chats/:chatId/turns` or `POST /first-turns`, with the current
`X-Grogu-Profile`. Send `multipart/form-data` with a `turn` field containing
the normal turn JSON and one `file` part per attachment, in order. The file
parts carry the original bytes, filename, and media type. Text-only turns
still send JSON.

`requestId` is a canonical UUID v4 and is required for attachments. An empty
`text` is valid only with attachments. When an image is sent without text,
the model is asked to describe it; the saved chat message still has no text.
Ordinary and side chats use the same turn route. Shared chats and automation run
records remain read-only, and automation authoring and scheduled turns cannot
attach files.
A busy chat returns `409 busy`; queue the batch in the tab for the next turn,
never convert it to steering.
`POST /chats` and first turns wait for other chat creation for the same
profile. Each request keeps its own chat or first-turn identity. The server
processes one first-turn upload at a time through admission. Other uploads
wait before parsing. A slow upload does not hold the chat creation gate.

The server inspects PNG, JPEG, WebP, GIF, HEIC and HEIF images. It exposes
matching UTF-8 `.txt`, `.md`/`.markdown`, `.csv`, and valid `.json` documents
to the text reader. Other files, including PDFs, remain downloads. In a native
chat, the upload line gives the worker the PDF path and names `pypdfium2`.
The worker can count pages, read page text, or render a page with no text.
The host does not parse the PDF or add its contents to the prompt. The backend
rejects invalid images, unsupported models, excessive image counts, and quota
failures before provider dispatch. The model SDK can re-encode images before
saving its journal; chat downloads still return the original uploaded bytes.
Errors include `attachment_invalid`, `attachment_images_unavailable`,
`attachment_too_large`, `attachments_unavailable`, and the existing
`request_too_large`, `quota_exceeded` and access errors.

The `start` event echoes `requestId`. After an uncertain response, read
`GET /chats/:chatId/turns/:requestId` with the current
profile. Its `ProtectedTurnReceiptResponse` contains `requestId` and
`state: "running" | "saved" | "not-admitted"`, with `runId` while running or
`messageId` when saved. `409 busy` means admission changed or is still pending;
it is not a definite rejection. Reusing an already saved request ID returns
`409 turn_already_admitted`, without another provider request. Retry an
unadmitted batch with the same ID, not a new ID. A saved user message is input
custody, not proof that its assistant finished; use the saved reply status.

Saved user messages carry `requestId` and ordered
`attachments: [{id, name, mimeType, size, kind}]`. New attachment bytes are plain
files under the protected state directory's dedicated `member-files` root,
separate from encrypted journals and attachment metadata. Unsupported text
formats and binary files are stored unchanged and downloaded as
`application/octet-stream`.
Images reach the provider as image parts. Alcove treats verified JPEG, HEIC,
and HEIF uploads as photos. It does not inspect the subject of the image. A JPEG
screenshot or a photo of a document follows the photo rule. Use PNG for a
screenshot or scan, or attach the original PDF, to keep those bytes unchanged.
PNG, WebP, and GIF image parts pass through unchanged.

At Send, the host prepares an upright, quality-88 JPEG model copy with a long
edge of at most 2,048 pixels. It never enlarges a photo. When a large JPEG's
copy is not smaller, the host uses the original JPEG bytes. A smaller JPEG
passes through unless it needs orientation or color correction. HEIC and HEIF
always need a JPEG for model input. New copies omit metadata such as location.
The host uses the existing color conversion to sRGB and tries the other
decoder if native photo conversion fails.

When a photo becomes smaller, its upload note gives the model both image
sizes and the path to the original. The model can crop the original with
Pillow to inspect a detail that the smaller copy does not show. If the original JPEG needs
orientation correction, the note gives its upright size and names Pillow’s
orientation operation. For HEIC and HEIF, the note tells the model to register
the worker’s HEIF decoder before it opens the original.

If converted files exceed the model byte limits, the host tries quality 85
and then 80 without raising the dimension limit. It can reduce a copy as far
as a 2,000-pixel long edge to meet that budget. Other image types are never
resized to meet the budget. Concurrent Sends share two preparation slots.
Each Send queues one photo at a time. Server shutdown can cancel preparation,
but a lost connection cannot. Existing chat history is not rewritten.

The SDK can still save both a resized model image and a full-resolution edit
source. A full-size source preserved fine detail better in repeated edits even
when both outputs had the same dimensions. Downloads and `/work/uploads` keep
the original bytes. To edit the original in the upload's chat, the native
image tool can select its mounted path.
Interactive native chats
always declare `attachment_read`; it accepts only server-bound document
references from this chat, including its inherited side-chat context. It
does not open binary attachments.
With no admitted documents it reports that there are no attachments.

Read saved bytes through `/files/:id`; these are downloads, never executable
pages. Shared readers use the existing `/shared/chats/:owner/:chat/files/:id`
route. Sharing revocation, member removal, chat deletion and artifact indexing
retain their existing owners. Rejected/canceled input files with no saved user
message are removed at settlement; no server drafts or backups are retained.
After restart, saved request IDs reconcile from the committed SDK journal.
Deleting a chat with keep-files moves input bytes to detached library files.
Each keeps the member's original name from the chat history, reduced to a valid
library filename; an unreadable history or a name with no usable characters
falls back to the stored `attachment-*` name. Files kept before this rule are
not renamed. Delete-files removes the inputs. The delete preview counts uploads
as exclusive: they live in one chat's own directory, so no other chat or file
share can use them. Neither choice leaves inputs in the deleted chat's
workspace. Do not retry a request against a deleted chat. There is no import
or fallback to the old ciphertext attachment path.
This is a forward-only storage cutover. Do not run code that cannot read the
plaintext attachment store and its retained artifact locations. Settle old
data before activation.

Historical widgets can carry `replaces`, the id of the newest earlier widget
with the same title in that chat. A side chat's chain starts after the forked
prefix, so it never points at the parent's widgets. The legacy `child-widget`
event has no `replaces`; clients use the same title rule for those.

`GET /api/protected/v1/storage/chats` lists the signed-in member's chats by
estimated size, largest first. Each estimate uses the same transcript, file,
and overhead charges as the quota. `usedBytes` also counts saved automation
definitions and transient child work. Neither is listed as a chat. `limitBytes`
is the member's effective limit, not the host's free disk space. It is `null`
for the owner, who has no limit. To delete a
reviewed chat, send its `version` in `If-Match` to the existing
`DELETE /api/protected/v1/chats/:id` route. Read storage again after deletion to
show the new total.

### Member storage limits

Initialization measures free space on the state volume. It reserves a 512 MiB
free-space floor and takes one-sixteenth of the remaining space as the shared
member budget (`globalBytes`). The default member limit (`userBytes`) is
512 MiB, or the shared budget if that is smaller. The owner can set a different
limit for one member. The owner has no member limit and is not stopped by the
shared budget, but the owner's data still counts toward it, and the free-space
floor applies to everyone. When the shared budget is full, members get
`413 quota_exceeded` with a message that names the server's shared storage, not
their own limit. The runtime counts canonical chat/transcript bytes and
independent member artifacts, including widgets and fetched files. Several chats
can reference one artifact without duplicating its content charge. It also counts
member memory notes, even after their chats are deleted, and counts
each saved automation definition against its owner profile and the global
budget. Automation storage uses its stored ciphertext bytes and the same 4 KiB
entry overhead as stored files. Generic file actions have no per-file storage
ceiling or per-operation growth ceiling. Other operations keep their existing growth limits.
File replacements reserve net growth and check space for temporary encrypted content.
Committed shrink and deletion release their charges. Renaming does not charge content twice.
The runtime reserves quota before writes so concurrent requests stay within the configured
limits. If a quota is reached, delete a chat or reduce a saved automation
definition to free space, or contact the server operator. The runtime does not
evict chats or keep backups. Deleting a chat retains its artifacts by default.
Delete unwanted artifacts separately to release their storage. A volume below its floor stops accepting writes
until space is available. Chat deletion remains available.

Member removal retires deleted response ratings, sharing links and grants in the warmed quota
ledger as part of committed removal publication, including grants charged to
other members. Clearing a whole-chat report reference releases its ciphertext
charge immediately; its retained consent row keeps the existing entry overhead.
Report descriptions and retention are unchanged. No restart or rescan is needed.

The owner reads a member's limit with
`GET /api/protected/v1/admin/people/:id/storage-limit`, where `:id` is the
person ID from `/admin/people`. The response has `usedBytes` (`null` before the
member's first sign-in), the effective `limitBytes` (`null` when `exempt`),
`defaultLimitBytes`, `customLimitBytes` (`null` for the default), `exempt`
(`true` for the owner), `minLimitBytes` (16 MiB), `maxLimitBytes` (the shared
budget), and an opaque `version`.

To set a limit, send `PUT` with the current `version` in `If-Match` and the JSON
body `{ "limitBytes": N }`. To restore the default, send `DELETE` with
`If-Match`. Both return the new state. The server checks the owner's live grant
again just before the write. Errors: `428 version_required`,
`409 version_conflict` (reload and retry), `409 limit_exempt` (the owner),
`400 invalid_limit` (the message names the allowed range), and
`404 person_not_found`. The value is stored in the shared state database and is
deleted when the person is removed. A limit below current use deletes nothing;
it stops further growth with `413 quota_exceeded`.

The listener finishes startup recovery before it opens. It measures committed storage after it opens.
Storage admission waits for the initial scan and uses current limits. If the scan fails, admission measures usage on demand.
After outstanding writes finish, the listener refreshes that measurement in the background.
Opening a chat can also start a background refresh if the measurement is missing or more than four
minutes old. Age alone does not invalidate accounting that still covers all writes.
Active requests charge the same shared ledger.
After the initial measurement succeeds, admissions never wait for a full storage scan.
If a later change leaves no trustworthy ledger, the listener refuses admission while it refreshes in the background.
An empty chat charges its fixed cost and transcript header before commit.
A side chat charges its fixed cost and copied transcript before commit.
The next turn can reuse those totals while the background measurement refreshes.
Each committed chat deletion releases its recorded charge before native worker cleanup.
When a metered file replacement shrinks measured storage, the ledger releases
the freed bytes without waiting for another scan. Later chat deletion credits
only the remaining charge.
SDK journals charge physical files. An append already owns its shared chunks,
so it only charges new files. A rewrite charges both copies until cleanup.
An uncertain commit or failed cleanup leaves its files charged. The next
startup uses the committed chunk map to remove journal files that no version
uses. The listener still measures actual free disk space on admission and charge.

Chat deletion and scheduled expiry credit report and run evidence only after
the database commits the cleanup. The background measurement reconciles
rating rows, partial cleanup, and uncertain commits.

The 8 MiB generated-write budget applies to charges per admission. Member
uploads use the separate attachment limits above. An out-of-band increase can
make a prepared total too small by the number of bytes added. There is no
fixed byte bound on such writes. Offline
maintenance must acquire the state-owner lock; a running listener holds it.
The preparation changes no stored data. A restart begins with a fresh scan.

Existing installs keep the limits that `init` measured. To apply the current
policy (512 MiB default, no 256 MiB shared cap), run the following command and
then restart the listener:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run refresh-storage-limits
```
