import { describe, expect, test } from 'bun:test';
import {
	createAudit,
	verifyChain,
	withIntegrity,
	type AuditEvent
} from '@absolutejs/audit';
import {
	s3AuditDelivery,
	createS3AuditSink,
	defaultKeyFor
} from '../src/index';

const makeMockPut = () => {
	const puts: { key: string; body: string; contentType: string }[] = [];
	const put = async (key: string, body: string, contentType: string) => {
		puts.push({ body, contentType, key });
	};
	return { put, puts };
};

const parseJsonl = (body: string): AuditEvent[] =>
	body
		.split('\n')
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as AuditEvent);

describe('createS3AuditSink — buffering + flush triggers', () => {
	test('buffers events; does not PUT until size threshold', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			maxBatchSize: 3,
			put
		});
		await sink.append({ at: 1, kind: 'a' });
		await sink.append({ at: 2, kind: 'b' });
		expect(puts).toHaveLength(0);
		await sink.append({ at: 3, kind: 'c' });
		// Size threshold reached — flush fires.
		await sink.flush?.();
		expect(puts).toHaveLength(1);
		const events = parseJsonl(puts[0]!.body);
		expect(events).toHaveLength(3);
	});

	test('flushes on size — maxBatchBytes', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			maxBatchBytes: 80, // small enough that 2 events overflow
			maxBatchSize: 1000,
			put
		});
		await sink.append({
			at: 1,
			kind: 'a',
			metadata: { padding: 'x'.repeat(30) }
		});
		await sink.append({
			at: 2,
			kind: 'b',
			metadata: { padding: 'y'.repeat(30) }
		});
		await sink.flush?.();
		expect(puts.length).toBeGreaterThanOrEqual(1);
		const allEvents = puts.flatMap((p) => parseJsonl(p.body));
		expect(allEvents).toHaveLength(2);
	});

	test('flush() drains the buffer', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			maxBatchSize: 1000,
			put
		});
		await sink.append({ at: 1, kind: 'a' });
		await sink.append({ at: 2, kind: 'b' });
		expect(puts).toHaveLength(0);
		await sink.flush?.();
		expect(puts).toHaveLength(1);
		expect(parseJsonl(puts[0]!.body)).toHaveLength(2);
	});

	test('close() flushes pending events and refuses further appends', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			maxBatchSize: 1000,
			put
		});
		await sink.append({ at: 1, kind: 'a' });
		await sink.close?.();
		expect(puts).toHaveLength(1);
		expect(() => sink.append({ at: 2, kind: 'late' })).toThrow(
			/sink is closed/
		);
	});

	test('empty flush is a no-op', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({ flushIntervalMs: 0, put });
		await sink.flush?.();
		expect(puts).toHaveLength(0);
	});

	test('content type is application/x-ndjson', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({ flushIntervalMs: 0, put });
		await sink.append({ at: 1, kind: 'a' });
		await sink.flush?.();
		expect(puts[0]!.contentType).toBe('application/x-ndjson');
	});

	test('JSONL body — one event per line, trailing newline', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({ flushIntervalMs: 0, put });
		await sink.append({ at: 1, kind: 'a' });
		await sink.append({ at: 2, kind: 'b' });
		await sink.append({ at: 3, kind: 'c' });
		await sink.flush?.();
		expect(puts).toHaveLength(1);
		const lines = puts[0]!.body.split('\n');
		expect(lines[lines.length - 1]).toBe(''); // trailing newline
		expect(lines.filter((line) => line.length > 0)).toHaveLength(3);
	});

	test('multiple flushes produce multiple objects', async () => {
		const { put, puts } = makeMockPut();
		const sink = createS3AuditSink({ flushIntervalMs: 0, put });
		await sink.append({ at: 1, kind: 'a' });
		await sink.flush?.();
		await sink.append({ at: 2, kind: 'b' });
		await sink.flush?.();
		expect(puts).toHaveLength(2);
	});
});

describe('defaultKeyFor — sortable lexical keys', () => {
	test('produces audit/<date>/<time>-<rand>.jsonl', () => {
		const keyFor = defaultKeyFor('audit/');
		const key = keyFor({
			batchEnd: 1748623380000,
			batchStart: 1748623335000, // 2025-05-30T17:22:15Z
			eventCount: 5
		});
		expect(key).toMatch(
			/^audit\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2}\.\d{3}-[0-9a-f]+\.jsonl$/
		);
	});

	test('two keys produced microseconds apart still sort chronologically', () => {
		const keyFor = defaultKeyFor('audit/');
		const earlier = keyFor({
			batchEnd: 1748623335000,
			batchStart: 1748623335000,
			eventCount: 1
		});
		const later = keyFor({
			batchEnd: 1748623336000,
			batchStart: 1748623336000,
			eventCount: 1
		});
		expect(earlier < later).toBe(true);
	});

	test('custom prefix replaces the default', () => {
		const keyFor = defaultKeyFor('tenant-A/audit/');
		const key = keyFor({
			batchEnd: 1748623335000,
			batchStart: 1748623335000,
			eventCount: 1
		});
		expect(key.startsWith('tenant-A/audit/')).toBe(true);
	});
});

describe('integrity chain survives batch boundaries', () => {
	test('verifyChain works across multiple S3 batches', async () => {
		const { put, puts } = makeMockPut();
		const s3Sink = createS3AuditSink({
			flushIntervalMs: 0,
			maxBatchSize: 5, // force flush every 5 events
			put
		});
		const sink = withIntegrity(s3Sink, { secret: 'k' });
		const audit = createAudit({ sinks: [sink] });
		// Required deliveries flush per event. Preserve acceptance order.
		for (let i = 0; i < 12; i++) {
			await audit.append({ at: i, kind: `evt-${i}` });
		}
		await audit.close();
		// Re-assemble the chain from the JSONL files in lexical-sort
		// order (which is chronological order).
		puts.sort((a, b) => a.key.localeCompare(b.key));
		const all = puts.flatMap((p) => parseJsonl(p.body));
		expect(all).toHaveLength(12);
		const result = await verifyChain(all, 'k');
		expect(result.ok).toBe(true);
	});
});

test('retains exact bytes and rejects concurrent reviews and stale decisions', async () => {
	const calls: string[][] = [];
	const reviews: string[] = [];
	const sink = createS3AuditSink({
		flushIntervalMs: 0,
		onPutError: () => {
			throw Error();
		},
		onReview: (r) => {
			reviews.push(r.actor);
		},
		put: async (k, b) => {
			calls.push([k, b]);
			if (calls.length <= 2) throw Error('uncertain');
		}
	});
	const event = { at: 1, kind: 'lost' };
	await sink.append(event);
	event.kind = 'changed';
	await expect(sink.flush!() as Promise<void>).rejects.toThrow('review');
	expect(() => sink.append(event)).toThrow('review');
	await expect(sink.close!() as Promise<void>).rejects.toThrow('review');
	expect(calls).toHaveLength(1);
	const r = {
		reviewId: sink.pendingReview()!.reviewId,
		actor: 'op',
		reason: 'verified absent',
		decision: 'retry' as const
	};
	const first = sink.resolve(r);
	await expect(sink.resolve(r)).rejects.toThrow();
	await expect(first).rejects.toThrow();
	await expect(sink.resolve(r)).rejects.toThrow();
	await sink.resolve({ ...r, reviewId: sink.pendingReview()!.reviewId });
	expect(calls[0]).toEqual(calls[1]);
	expect(calls[0]).toEqual(calls[2]);
	expect(calls[0]![1]).toContain('lost');
	expect(sink.pendingReview()).toBeUndefined();
	expect(reviews).toEqual(['op', 'op']);
	await sink.close!();
});
test('timer error requires confirmation and never retries automatically', async () => {
	let attempts = 0;
	const sink = createS3AuditSink({
		flushIntervalMs: 5,
		put: async () => {
			attempts++;
			throw Error();
		},
		onPutError: () => {}
	});
	await sink.append({ at: 1, kind: 'timer' });
	for (let i = 0; i < 50 && !sink.pendingReview(); i++) await Bun.sleep(10);
	await Bun.sleep(20);
	await sink.resolve({
		reviewId: sink.pendingReview()!.reviewId,
		actor: 'op',
		reason: 'receipt',
		decision: 'confirm'
	});
	await sink.close!();
	expect(attempts).toBe(1);
});
test('validates limits and counts byte length including newline', () => {
	const put = async () => {};
	for (const invalid of [-1, 0, NaN, 1.1])
		expect(() => createS3AuditSink({ put, maxBatchSize: invalid })).toThrow();
	const event = { at: 1, kind: '雪' };
	const sink = createS3AuditSink({
		put,
		flushIntervalMs: 0,
		maxBatchBytes: JSON.stringify(event).length + 1
	});
	expect(() => sink.append(event)).toThrow('maxBatchBytes');
});

test('durable delivery repeats the scoped key and exact body after restart', async () => {
	const { puts, put } = makeMockPut();
	const envelope = {
		tenant: 'a/b',
		destination: 'archive',
		eventId: 'é',
		event: { kind: 'x', at: 1 },
		body: '{"at":1,"kind":"x"}\n'
	};
	await s3AuditDelivery(put)(envelope);
	await s3AuditDelivery(put)(envelope);
	await s3AuditDelivery(put)({ ...envelope, tenant: 'b' });
	expect(puts[0]).toEqual(puts[1]);
	expect(puts[0]!.body).toEqual(envelope.body);
	expect(puts[0]!.key).not.toEqual(puts[2]!.key);
});
test('required Audit fails on uncertain PUT even below the batch threshold', async () => {
	const sink = createS3AuditSink({
		flushIntervalMs: 0,
		put: async () => {
			throw Error();
		},
		onPutError: () => {}
	});
	const audit = createAudit({ sinks: [sink], onError: () => {} });
	await expect(audit.append({ kind: 'test' })).rejects.toMatchObject({
		reason: 'delivery'
	});
	expect(sink.pendingReview()).toBeDefined();
	await expect(audit.close()).rejects.toMatchObject({ reason: 'drain' });
});

test('bounds a stalled upload and retains the next batch through review', async () => {
	let reject!: (e: unknown) => void;
	const gate = new Promise<void>((_, r) => {
		reject = r;
	});
	const bodies: string[] = [];
	const sink = createS3AuditSink({
		maxBatchSize: 1,
		flushIntervalMs: 0,
		onPutError() {},
		put: async (_, body) => {
			bodies.push(body);
			if (bodies.length === 1) await gate;
		}
	});
	const one = sink.append({ at: 1, kind: 'a' });
	const two = sink.append({ at: 2, kind: 'b' });
	expect(() => sink.append({ at: 3, kind: 'c' })).toThrow('full');
	reject(Error('lost'));
	const results = await Promise.allSettled([one, two]);
	expect(results.map((x) => x.status)).toEqual(['rejected', 'rejected']);
	await sink.resolve({
		reviewId: sink.pendingReview()!.reviewId,
		actor: 'op',
		reason: 'confirmed',
		decision: 'confirm'
	});
	await sink.close!();
	expect(bodies.map((x) => JSON.parse(x).kind)).toEqual(['a', 'b']);
});
