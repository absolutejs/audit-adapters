/**
 * @absolutejs/audit-s3 — S3-compatible `AuditSink` for `@absolutejs/audit`.
 *
 * S3 objects are immutable (no real "append"), so the sink buffers events
 * in memory and flushes them as JSONL files keyed by time. Object keys
 * are lexically sortable so `aws s3 ls` (or any equivalent) returns
 * events in chronological order; the date prefix makes lifecycle policies
 * straightforward ("delete `audit/2026-01-*` after 7 years").
 *
 * **Driver-agnostic.** Takes a narrow `put(key, body)` callback so it
 * works with AWS SDK v3, Cloudflare R2 (via fetch + signed URLs or the
 * R2 Workers binding), Backblaze B2's S3-compatible API, MinIO, or
 * anything else that exposes "put a string at a key" semantics. No
 * `@aws-sdk/client-s3` hard dependency.
 *
 * **Flush triggers** (whichever fires first):
 *   - **Size**: `maxBatchSize` events buffered (default 1000) OR
 *     `maxBatchBytes` of serialized JSONL (default 5MB).
 *   - **Time**: `flushIntervalMs` since last flush (default 5_000).
 *   - **Manual**: `await sink.flush()` from the caller.
 *   - **Close**: `await sink.close()` drains the buffer + clears the
 *     interval timer.
 *
 * Required Audit destinations flush before acceptance. For durable delivery,
 * use s3AuditDelivery with the transactional outbox.
 */
import type { AuditEvent, AuditSink, AuditEnvelope } from '@absolutejs/audit';
import {
	auditFailure,
	auditSinkId,
	recordAuditFailure,
	recordAuditSuccess
} from '@absolutejs/audit/health';

/**
 * The single S3 operation the sink needs. Implement against your
 * preferred SDK; the sink calls `put(key, body, contentType)` with
 * `'application/x-ndjson'` and expects a resolved Promise on success
 * or a rejection on failure.
 */
export type S3PutFn = (
	key: string,
	body: string,
	contentType: string
) => Promise<void>;

export type S3KeyOptions = {
	/** First event's `at` in the batch. */
	batchStart: number;
	/** Last event's `at` in the batch. */
	batchEnd: number;
	/** How many events the batch contains. */
	eventCount: number;
};

export type CreateS3AuditSinkOptions = {
	/**
	 * The S3 PUT operation. Receives the object key (relative to whatever
	 * bucket your put implementation targets), the serialized JSONL body,
	 * and a content-type hint (`'application/x-ndjson'`).
	 */
	put: S3PutFn;
	/**
	 * Key prefix. Default `'audit/'`. Useful when one bucket holds
	 * multiple audit streams — `'audit/tenant-A/'`, `'audit/system/'`, etc.
	 */
	prefix?: string;
	/**
	 * Build the object key from batch metadata. Default produces keys
	 * like `audit/2026-05-30/19-42-15.123-abcd1234.jsonl`. The default
	 * is intentionally sortable end-to-end so `s3 ls --prefix audit/`
	 * returns chronological order; override only when you need a
	 * different layout (e.g., per-tenant fan-out, hourly partitions).
	 */
	keyFor?: (params: S3KeyOptions) => string;
	/** Flush when the buffer reaches this many events. Default 1000. */
	maxBatchSize?: number;
	/** Flush when serialized JSONL would exceed this many bytes. Default 5MB. */
	maxBatchBytes?: number;
	/**
	 * Flush every N ms regardless of buffer state. Set to `0` or
	 * `Infinity` to disable the timer (size/manual-only flushing).
	 * Default 5000.
	 */
	flushIntervalMs?: number;
	/**
	 * A failed PUT pauses the sink. Use pendingReview and resolve after reconciliation.
	 */
	onReview?: (decision: S3Decision, key: string) => void | Promise<void>;
	onPutError?: (error: unknown, key: string, events: AuditEvent[]) => void;
	/**
	 * How long one PUT may take before it counts as failed (and the sink waits
	 * for review, since it may still have landed). Default 30 seconds.
	 */
	putTimeoutMs?: number;
	/** Override `Date.now` for tests. */
	clock?: () => number;
};

const TWO = 2;
const FOUR = 4;
const TEN = 10;

const pad = (n: number, width: number): string =>
	String(n).padStart(width, '0');

/**
 * Default object-key generator. Produces lexically-sortable keys of
 * the form `<prefix><YYYY-MM-DD>/<HH-MM-SS>.<ms>-<rand>.jsonl`. The
 * date prefix is the natural lifecycle-policy boundary; the time
 * suffix is unique within the millisecond via a random tail so two
 * flushes at the same instant don't collide.
 */
export const defaultKeyFor =
	(prefix: string) =>
	(params: S3KeyOptions): string => {
		const date = new Date(params.batchStart);
		const datePart = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1, TWO)}-${pad(date.getUTCDate(), TWO)}`;
		const timePart = `${pad(date.getUTCHours(), TWO)}-${pad(date.getUTCMinutes(), TWO)}-${pad(date.getUTCSeconds(), TWO)}.${pad(date.getUTCMilliseconds(), 3)}`;
		const rand = crypto.randomUUID().replaceAll('-', '');
		return `${prefix}${datePart}/${timePart}-${rand}.jsonl`;
	};

const DEFAULTS = {
	flushIntervalMs: 5000,
	maxBatchBytes: 5_000_000,
	maxBatchSize: 1000,
	prefix: 'audit/'
};

const CONTENT_TYPE = 'application/x-ndjson';
const DEFAULT_PUT_TIMEOUT_MS = 30_000;

/* A PUT that never answers would hold the batch, and every record after it. */
const withTimeout = (run: Promise<void>, timeoutMs: number) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const error = new Error(`S3 PUT timed out after ${timeoutMs} ms`);
			error.name = 'TimeoutError';
			reject(error);
		}, timeoutMs);
		timer.unref?.();
	});
	return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
};

export type S3Incident = { key: string; body: string; reviewId: string };
export type S3Decision = {
	reviewId: string;
	decision: 'confirm' | 'retry';
	actor: string;
	reason: string;
};
export type S3AuditSink = AuditSink & {
	pendingReview: () => S3Incident | undefined;
	resolve: (review: S3Decision) => Promise<void>;
};
function valid(v: unknown): v is string {
	return typeof v === 'string' && !!v.trim() && !v.includes('\0');
}
function checkKey(key: string) {
	if (!valid(key) || Buffer.byteLength(key) > 1024)
		throw TypeError('Invalid S3 key');
	return key;
}
/** Stable UTF-8 object identity for use with the durable Audit outbox. */
export function auditObjectKey({
	tenant,
	destination,
	eventId
}: Pick<AuditEnvelope, 'tenant' | 'destination' | 'eventId'>) {
	const parts = [tenant, destination, eventId];
	if (!parts.every(valid)) throw TypeError('Invalid S3 delivery identity');
	return checkKey(
		'audit/outbox/v1/' +
			parts.map((s) => 'id-' + encodeURIComponent(s)).join('/') +
			'.jsonl'
	);
}
export function s3AuditDelivery(put: S3PutFn) {
	if (typeof put !== 'function') throw TypeError('Supply an S3 PUT');
	return async (envelope: AuditEnvelope) => {
		await put(auditObjectKey(envelope), envelope.body, CONTENT_TYPE);
	};
}
export const createS3AuditSink = (
	options: CreateS3AuditSinkOptions
): S3AuditSink => {
	const {
		put,
		prefix = DEFAULTS.prefix,
		maxBatchSize = DEFAULTS.maxBatchSize,
		maxBatchBytes = DEFAULTS.maxBatchBytes,
		flushIntervalMs = DEFAULTS.flushIntervalMs,
		keyFor = defaultKeyFor(prefix),
		onPutError,
		onReview,
		putTimeoutMs = DEFAULT_PUT_TIMEOUT_MS
	} = options;
	if (
		!Number.isSafeInteger(putTimeoutMs) ||
		putTimeoutMs < 1 ||
		putTimeoutMs > 2147483647
	)
		throw TypeError('Invalid S3 putTimeoutMs');
	for (const f of [put, keyFor])
		if (typeof f !== 'function') throw TypeError('Missing S3 callback');
	for (const f of [onPutError, onReview, options.clock])
		if (f !== undefined && typeof f !== 'function')
			throw TypeError('Invalid S3 callback');
	if (
		typeof prefix !== 'string' ||
		![maxBatchSize, maxBatchBytes].every(
			(n) => Number.isSafeInteger(n) && n > 0
		) ||
		!(
			flushIntervalMs === Infinity ||
			(Number.isSafeInteger(flushIntervalMs) &&
				flushIntervalMs >= 0 &&
				flushIntervalMs <= 2147483647)
		)
	)
		throw TypeError('Invalid S3 buffer settings');
	let lines: string[] = [],
		bytes = 0,
		first = 0,
		last = 0;
	let closed = false,
		review: S3Incident | undefined,
		reviewing = false;
	let active: Promise<void> | undefined;
	function assertReady() {
		if (review || reviewing)
			throw auditFailure('paused', 'S3 upload requires review');
	}
	async function upload(key: string, body: string) {
		try {
			await withTimeout(
				Promise.resolve().then(() => put(key, body, CONTENT_TYPE)),
				putTimeoutMs
			);
		} catch (cause) {
			review = { key, body, reviewId: crypto.randomUUID() };
			// The driver's error stays as the cause, so health checks can tell
			// refused credentials from an unreachable bucket.
			const error = Error('S3 upload requires review', { cause });
			try {
				if (onPutError)
					void Promise.resolve(
						onPutError(
							error,
							key,
							body
								.trimEnd()
								.split('\n')
								.map((line) => JSON.parse(line))
						)
					).catch(() => {});
				else console.error('[audit-s3] upload requires review');
			} catch {}
			throw error;
		}
	}
	function submit() {
		if (active) return active;
		if (!lines.length) return Promise.resolve();
		const key = checkKey(
			keyFor({ eventCount: lines.length, batchStart: first, batchEnd: last })
		);
		const body = lines.join('');
		lines = [];
		bytes = 0;
		active = Promise.resolve()
			.then(() => upload(key, body))
			.finally(() => {
				active = undefined;
			});
		return active;
	}
	async function flush() {
		assertReady();
		if (active) await active;
		assertReady();
		if (lines.length) await submit();
	}
	const timer =
		flushIntervalMs > 0 && Number.isFinite(flushIntervalMs)
			? setInterval(() => {
					if (!active && !review && !reviewing && lines.length)
						void flush().then(
							() => recordAuditSuccess('copies', String(auditSinkId(sink))),
							(error: unknown) =>
								recordAuditFailure('copies', String(auditSinkId(sink)), error)
						);
				}, flushIntervalMs)
			: undefined;
	timer?.unref?.();
	const sink: S3AuditSink = {
		name: 's3',
		append(event) {
			if (closed) throw Error('S3 sink is closed');
			assertReady();
			if (
				!Number.isSafeInteger(event.at) ||
				event.at < 0 ||
				event.at > 8640000000000000 ||
				!valid(event.kind)
			)
				throw TypeError('Invalid audit event');
			const line = JSON.stringify(event) + '\n',
				size = Buffer.byteLength(line);
			if (size > maxBatchBytes)
				throw auditFailure('invalid', 'Audit event exceeds maxBatchBytes');
			let earlier: Promise<void> | undefined;
			if (lines.length >= maxBatchSize || bytes + size > maxBatchBytes) {
				if (active) throw auditFailure('full', 'Audit S3 buffer full');
				earlier = submit();
			}
			if (!lines.length) first = event.at;
			last = event.at;
			lines.push(line);
			bytes += size;
			if (lines.length >= maxBatchSize || bytes >= maxBatchBytes)
				return flush();
			return earlier;
		},
		flush,
		close: async () => {
			closed = true;
			clearInterval(timer);
			await flush();
		},
		pendingReview: () => review && { ...review },
		async resolve(input) {
			const r = { ...input };
			if (
				active ||
				reviewing ||
				!review ||
				r.reviewId !== review.reviewId ||
				!valid(r.actor) ||
				!valid(r.reason) ||
				!['retry', 'confirm'].includes(r.decision)
			)
				throw Error('Invalid or stale S3 review');
			const { key, body } = review;
			reviewing = true;
			try {
				await onReview?.({ ...r }, key);
				if (r.decision === 'retry') await upload(key, body);
				review = undefined;
			} finally {
				reviewing = false;
			}
		}
	};
	return sink;
};
export { DEFAULTS as S3_AUDIT_SINK_DEFAULTS };
