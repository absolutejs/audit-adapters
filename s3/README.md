# @absolutejs/audit-s3

Archive Audit events as JSONL through an injected `put(key, body, contentType)` callback. Version 0.2 requires Audit 0.3.

## Health and timeouts

- A PUT that takes longer than `putTimeoutMs` (default 30 seconds) counts as
  failed, and the sink waits for review, since the object may still land.
- A failed PUT keeps the driver's error as the cause. `@absolutejs/audit/health`
  can then tell refused credentials (`InvalidAccessKeyId`, 403) from a bucket
  that can't be reached or a timeout.
- While a sink waits for review, its writes fail as `paused`. A buffer that is
  full while an upload is in flight fails as `full`.
- Flushes run by the background timer are recorded in `audit_copies`.

## Durable delivery

For critical evidence, use the [Audit transactional outbox](https://github.com/absolutejs/audit#durable-delivery-with-postgresql). Run a worker against one stable destination and bucket.

```ts
import { s3AuditDelivery, auditObjectKey } from '@absolutejs/audit-s3'

const result = await outbox.runOnce({
  tenant: 'store',
  destination: 'archive',
  deliver: s3AuditDelivery(put)
})
```

The outbox stores exact JSONL bytes before delivery. `auditObjectKey(intent)` derives the key from the immutable tenant, destination and event ID. Preserve that mapping across restarts. Configure one PUT attempt and conditional create in the client. Treat an existing object as uncertain until you verify its contents. Check unconfirmed counts and review rows through the outbox. Confirm only an exact match. Replay only after confirming absence and stopping the original operation. A failed PUT never automatically repeats in the adapter.

## Migration from 0.1

```ts
import { createS3AuditSink } from '@absolutejs/audit-s3'
import { createAudit, bestEffort } from '@absolutejs/audit'

const archive = createS3AuditSink({
  put, maxBatchSize: 1000, maxBatchBytes: 5000000, flushIntervalMs: 5000,
  onReview: async (review, key) => saveOperatorDecision(review, key)
})
const audit = createAudit({ sinks: [primary, bestEffort(archive)] })
```

- An unwrapped required archive must complete a flush for each append. Use bestEffort only for optional batching. Unflushed or uncertain in-memory batches disappear if the process dies. Use the outbox for crash recovery.
- Limits must be positive safe integers. The byte cap includes the newline and UTF-8 encoding. Oversized events are rejected. At most one upload and one further batch are held. A full buffer during an upload rejects new work. Zero or Infinity disables periodic flushing.
- A rejected PUT pauses admission, stops automatic uploads and rejects drains. Inspect `archive.pendingReview()` in a privileged handler. It returns reviewId, key and body. Protect this sensitive content. The optional onPutError hook receives a generic error, key and event snapshots.
- After authorization and reconciliation, await `archive.resolve({reviewId, actor, reason, decision})` with confirm or retry. The optional onReview hook runs before either action. A retry reuses the exact key and bytes. Another failure requires a fresh review. Drain the archive directly after review, including when the parent logger already closed.
- A failed custom key generator leaves the batch buffered and causes manual flush to reject before any PUT. Use a unique key function. Default keys contain a UTC timestamp and random suffix. Do not infer a total order from ties.

## License

Apache 2.0. Substrate-adjacent — rides `@absolutejs/audit`
(BSL Tier A).
