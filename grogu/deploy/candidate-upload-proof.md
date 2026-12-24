# Ordinary upload release gate

Use the unmodified candidate host and guest in the disposable qualification
lane. Start `member-worker-warm-lane.mjs` with `--member-files --ordinary-upload`.
This prepares the account and mount without the legacy forced Bash canary.

```sh
node grogu/deploy/candidate-upload-proof.mjs \
  --stage "$GROGU_STAGE" --host "$HOST" --host-commit "$CANDIDATE_SHA" \
  --inputs "$PINNED_INPUTS" --pin "$PIN" --receipt "$NEW_RECEIPT"
```

The gate runs one ordinary upload per model: Luna and Haiku 5.5. Each turn
must finish and include the file's random marker in the saved answer. The
strict two-line prompt runs separately as non-blocking telemetry. There are
no retries.

Keep the receipt even on failure. A failed turn records the request and chat
IDs, tool events, and saved messages before verified deletion. Tool events
show completion, not the path or result bytes. If a read completed but the
answer lacks the marker, the gate does not infer where it was lost.
