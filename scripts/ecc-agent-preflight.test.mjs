import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const { runPreflight, expandQueryForConsult, resolveEccRoot } = require('./ecc-agent-preflight.js');

test('expandQueryForConsult translates Chinese engineering prompts into English keywords', () => {
	const q1 = expandQueryForConsult('帮我修复linux更新失败并测试所有功能', { primary: 'javascript' });
	assert.match(q1, /\btest\b/);
	assert.match(q1, /\bdebug\b/);
	assert.match(q1, /\bdeployment\b/);

	const q2 = expandQueryForConsult('纯中文问题没有任何关键词', { primary: 'typescript' });
	assert.match(q2, /\btypescript\b/);
});

test('runPreflight returns non-empty ECC skills and agents for Chinese prompts', () => {
	const result = runPreflight({
		prompt: '帮我修复linux更新失败并测试所有功能',
		cwd: repoRoot,
	});
	assert.equal(result.ok, true);
	assert.ok(result.matchedSkills.length > 0, `expected matchedSkills, got ${JSON.stringify(result)}`);
	assert.ok(result.matchedAgents.length > 0, `expected matchedAgents, got ${JSON.stringify(result)}`);
	assert.ok(result.systemPrompt.includes('<ecc-recommendations>'));
});

test('runPreflight handles pure-Chinese prompts without crashing', () => {
	const result = runPreflight({
		prompt: '测试所有的功能无误可用',
		cwd: repoRoot,
	});
	assert.equal(result.ok, true);
	assert.ok(result.matchedSkills.length > 0, `expected matchedSkills, got ${JSON.stringify(result)}`);
});

test('runPreflight enforces language/domain gating so irrelevant specialists never leak', () => {
	const tsResult = runPreflight({
		prompt: '帮我重构这个TypeScript组件并写单元测试',
		cwd: repoRoot,
	});
	assert.equal(tsResult.ok, true);
	assert.ok(!tsResult.matchedAgents.includes('fsharp-reviewer'), `unexpected fsharp-reviewer in ${JSON.stringify(tsResult.matchedAgents)}`);
	assert.ok(!tsResult.matchedSkills.some(s => /^(?:flutter|csharp|quarkus)-/.test(s)), `unexpected gated skill in ${JSON.stringify(tsResult.matchedSkills)}`);

	const secResult = runPreflight({
		prompt: 'review my auth code for security vulnerabilities',
		cwd: repoRoot,
	});
	assert.equal(secResult.ok, true);
	assert.ok(secResult.matchedAgents.includes('security-reviewer'), `expected security-reviewer, got ${JSON.stringify(secResult.matchedAgents)}`);
	assert.ok(secResult.matchedSkills.includes('security-review'), `expected security-review, got ${JSON.stringify(secResult.matchedSkills)}`);
	assert.ok(!secResult.matchedSkills.includes('flutter-dart-code-review'));

	const dbResult = runPreflight({
		prompt: '优化PostgreSQL慢查询和数据库索引',
		cwd: repoRoot,
	});
	assert.equal(dbResult.ok, true);
	assert.ok(dbResult.matchedAgents.includes('database-reviewer'), `expected database-reviewer, got ${JSON.stringify(dbResult.matchedAgents)}`);
});

test('stage-ecc.mjs stages ECC payload and preflight scripts cleanly', () => {
	const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-stage-ecc-'));
	try {
		execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'stage-ecc.mjs'), tmpTarget], {
			cwd: repoRoot,
			stdio: 'pipe',
		});
		const stagedRoot = path.join(tmpTarget, 'resources', 'mobius-ecc');
		assert.equal(fs.existsSync(path.join(tmpTarget, 'scripts', 'ecc-agent-preflight.js')), true);
		assert.equal(fs.existsSync(path.join(stagedRoot, 'package.json')), true);
		assert.equal(fs.existsSync(path.join(stagedRoot, 'scripts', 'ecc-agent-preflight.js')), true);
		assert.equal(resolveEccRoot(tmpTarget), stagedRoot);
	} finally {
		fs.rmSync(tmpTarget, { recursive: true, force: true });
	}
});
