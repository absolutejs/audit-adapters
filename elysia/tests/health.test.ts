import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { createAudit, memorySink } from '@absolutejs/audit';
import {
	clearAuditHealthLog,
	createAuditHealthChecks
} from '@absolutejs/audit/health';
import { auditElysia } from '../src/index';

beforeEach(() => clearAuditHealthLog());
afterEach(() => clearAuditHealthLog());

test('records lost to a failing redact reach audit_intake', async () => {
	const audit = createAudit({ sinks: [memorySink()] });
	const failures: string[] = [];
	const app = new Elysia()
		.use(
			auditElysia({
				audit,
				onAuditFailure: (phase) => void failures.push(phase),
				redact() {
					throw Object.assign(Error('private'), { code: 'ETIMEDOUT' });
				}
			})
		)
		.get('/', () => 'ok');
	for (let i = 0; i < 3; i += 1)
		await app.handle(new Request('http://localhost/'));
	for (let i = 0; i < 50 && failures.length < 3; i++) await Bun.sleep(5);
	const intake = createAuditHealthChecks({ graceMs: 0 }).find(
		(check) => check.name === 'audit_intake'
	);
	const result = await intake?.check();
	expect(result?.status).toBe('fail');
	expect(result?.message).toContain("doesn't answer in time");
	await audit.close();
});
