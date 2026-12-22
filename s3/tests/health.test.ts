import { afterEach, describe, expect, test } from 'bun:test';
import {
	auditFailureKind,
	clearAuditHealthLog
} from '@absolutejs/audit/health';
import { createS3AuditSink } from '../src/index';

afterEach(() => clearAuditHealthLog());

describe('audit-s3 health', () => {
	test("a refused PUT keeps the driver's error, and later writes say paused", async () => {
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			onPutError: () => {},
			put: async () => {
				throw Object.assign(new Error('Access Key Id does not exist'), {
					$metadata: { httpStatusCode: 403 },
					name: 'InvalidAccessKeyId'
				});
			}
		});
		await sink.append({ at: 1, kind: 'x' });
		const failed = await Promise.resolve().then(() => sink.flush?.()).catch((error: unknown) => error);
		expect(auditFailureKind(failed)).toBe('credentials');
		let paused: unknown;
		try {
			await sink.append({ at: 2, kind: 'x' });
		} catch (error) {
			paused = error;
		}
		expect(auditFailureKind(paused)).toBe('paused');
	});

	test('a PUT that never answers times out and waits for review', async () => {
		const sink = createS3AuditSink({
			flushIntervalMs: 0,
			onPutError: () => {},
			put: () => new Promise<void>(() => {}),
			putTimeoutMs: 20
		});
		await sink.append({ at: 1, kind: 'x' });
		const failed = await Promise.resolve().then(() => sink.flush?.()).catch((error: unknown) => error);
		expect(auditFailureKind(failed)).toBe('timeout');
		expect(sink.pendingReview()).toBeDefined();
	});
});
