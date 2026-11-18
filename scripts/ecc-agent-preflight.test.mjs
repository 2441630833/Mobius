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
