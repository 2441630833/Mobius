import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import {
	parseContinueConfigYaml,
	parseMobiusEnv,
	redactModelConfig,
	resolveModelConfig,
	validateEndpointUrl,
} from './config.mjs';
import { discoverCapabilities, loadRoleProfile, searchCapabilities } from './skills.mjs';
import { createWorkspaceToolset, safeWorkspacePath } from './tools.mjs';
import { buildSystemPrompt, runAgentTurn } from './engine.mjs';
import { ensureFacadeConfig, MOBIUS_FACADE_CLIS, stripJsonCommentsAndTrailingCommas } from '../facade/ensure-config.mjs';
import { checkPlatformCompatibility, resolveFacadeHome } from '../facade/resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('config: parses Mobius INI .env profiles and prioritizes active/requested profile', () => {
	const raw = `
# Header comment
AI_ACTIVE_PROFILE=deepseek

[openai]
AI_PROVIDER=openai
AI_BASE_URL=https://api.openai.com/v1
AI_API_KEY=sk-openai
AI_MODEL=gpt-4o

[deepseek]
AI_PROVIDER=deepseek
AI_BASE_URL="https://api.deepseek.com/v1"
AI_API_KEY='sk-deepseek'
AI_MODEL=deepseek-chat
`;
	const parsed = parseMobiusEnv(raw);
	assert.equal(parsed.activeProfile, 'deepseek');
	assert.equal(parsed.profiles.deepseek.AI_MODEL, 'deepseek-chat');
	assert.equal(parsed.profiles.deepseek.AI_API_KEY, 'sk-deepseek');

	const dir = makeTempDir('mobius-agent-env-');
	try {
		fs.writeFileSync(path.join(dir, '.env'), raw, 'utf8');
		const active = resolveModelConfig({ cwd: dir, mobiusRoot: null, env: {}, homeDir: dir });
		assert.equal(active.model, 'deepseek-chat');
		assert.equal(active.profile, 'deepseek');
		assert.equal(active.baseUrl, 'https://api.deepseek.com/v1');

		const overridden = resolveModelConfig({ cwd: dir, mobiusRoot: null, env: {}, homeDir: dir, envProfile: 'openai', cliModel: 'gpt-4.1' });
		assert.equal(overridden.model, 'gpt-4.1');
		assert.equal(overridden.apiKey, 'sk-openai');

		const redacted = redactModelConfig(overridden);
		assert.equal('apiKey' in redacted, false);
		assert.equal(redacted.apiKeyConfigured, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('config: parses ~/.continue/config.yaml with secret interpolation and skips embed models', () => {
	const yaml = `
name: Mobius
models:
  - name: local-embed
    provider: transformers.js
    model: all-MiniLM-L6-v2
    roles:
      - embed
  - name: cloud-chat
    provider: openai
    model: deepseek-v3
    apiBase: https://api.siliconflow.cn/v1/
    apiKey: \${{ secrets.SILICONFLOW_KEY }}
    roles:
      - chat
`;
	const models = parseContinueConfigYaml(yaml, { SILICONFLOW_KEY: 'sk-secret-123' });
	assert.equal(models.length, 1);
	assert.equal(models[0].name, 'cloud-chat');
	assert.equal(models[0].apiKey, 'sk-secret-123');

	const dir = makeTempDir('mobius-agent-cont-');
	try {
		const contDir = path.join(dir, '.continue');
		fs.mkdirSync(contDir, { recursive: true });
		fs.writeFileSync(path.join(contDir, 'config.yaml'), yaml, 'utf8');
		fs.writeFileSync(path.join(contDir, '.env'), 'SILICONFLOW_KEY=sk-secret-123\n', 'utf8');

		const cfg = resolveModelConfig({ cwd: dir, mobiusRoot: null, env: {}, homeDir: dir });
		assert.equal(cfg.model, 'deepseek-v3');
		assert.equal(cfg.baseUrl, 'https://api.siliconflow.cn/v1');
		assert.equal(cfg.apiKey, 'sk-secret-123');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('config: validates endpoint URL security (HTTPS or loopback HTTP only)', () => {
	assert.equal(validateEndpointUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
	assert.equal(validateEndpointUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
	assert.equal(validateEndpointUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
	assert.throws(() => validateEndpointUrl('http://example.com/v1'), /HTTPS or loopback HTTP/);
});

test('skills: discovers workspace skills and repo ECC specialist profiles', () => {
	const dir = makeTempDir('mobius-agent-skills-');
	try {
		const customSkillDir = path.join(dir, '.agents', 'skills', 'demo-skill');
		fs.mkdirSync(customSkillDir, { recursive: true });
		fs.writeFileSync(
			path.join(customSkillDir, 'SKILL.md'),
			'---\nname: demo-skill\ndescription: Custom workspace skill for testing\n---\nAlways run unit tests.\n',
			'utf8',
		);

		const caps = discoverCapabilities({ cwd: dir, mobiusRoot: REPO_ROOT });
		assert.ok(caps.skills.has('demo-skill'));
		assert.equal(caps.skills.get('demo-skill').source, 'workspace');

		// ECC submodule in Mobius provides planner / code-reviewer / architect / tdd-guide
		if (caps.eccRoot) {
			const reviewer = loadRoleProfile(caps, 'code-reviewer');
			assert.ok(reviewer, 'expected code-reviewer ECC profile');
			assert.ok(reviewer.content.length > 20);
		}

		const hits = searchCapabilities(caps, 'demo-skill', { kind: 'skill' });
		assert.equal(hits[0].name, 'demo-skill');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('tools: safeWorkspacePath blocks traversal and secret paths; edit/search/run work safely', async () => {
	const dir = makeTempDir('mobius-agent-tools-');
	try {
		await assert.rejects(() => safeWorkspacePath(dir, '../outside.txt'), /traverse|outside/);
		await assert.rejects(() => safeWorkspacePath(dir, '.env'), /\.env/);
		await assert.rejects(() => safeWorkspacePath(dir, '.git/config'), /\.git/);
		await assert.rejects(() => safeWorkspacePath(dir, path.join(dir, 'abs.txt')), /workspace-relative/);

		const caps = discoverCapabilities({ cwd: dir, mobiusRoot: null });
		let deniedCalled = false;
		const toolset = createWorkspaceToolset({
			cwd: dir,
			capabilities: caps,
			approveCommand: async cmd => {
				if (cmd === 'deny-me') {
					deniedCalled = true;
					return false;
				}
				return true;
			},
		});

		await toolset.execute('write_file', { path: 'src/hello.txt', content: 'alpha\nbeta\nalpha\n' });
		const readOut = await toolset.execute('read_file', { path: 'src/hello.txt', start_line: 1, end_line: 3 });
		assert.match(readOut, /2: beta/);

		// Ambiguous target without replace_all must refuse
		await assert.rejects(
			() => toolset.execute('edit_file', { path: 'src/hello.txt', target: 'alpha', replacement: 'ALPHA' }),
			/matched 2 times/,
		);
		await toolset.execute('edit_file', { path: 'src/hello.txt', target: 'beta', replacement: 'BETA' });
		const searchOut = await toolset.execute('search_files', { query: 'BETA' });
		assert.match(searchOut, /src\/hello\.txt:2: BETA/);

		const denied = JSON.parse(await toolset.execute('run_command', { command: 'deny-me' }));
		assert.equal(deniedCalled, true);
		assert.equal(denied.status, 'denied');

		const ran = JSON.parse(await toolset.execute('run_command', { command: process.execPath, args: ['-e', 'console.log("ok-tool")'] }));
		assert.equal(ran.exitCode, 0);
		assert.match(ran.output, /ok-tool/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('engine + cli: executes multi-step tool loop against mock OpenAI server and enforces loop guard', async () => {
	const dir = makeTempDir('mobius-agent-engine-');
	fs.writeFileSync(path.join(dir, 'note.txt'), 'before', 'utf8');

	let turnCounter = 0;
	const server = http.createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		const payload = JSON.parse(body);
		turnCounter++;

		res.setHeader('Content-Type', 'application/json');
		if (payload.model === 'mock-loop') {
			// Always emit the same tool call to trigger loop hygiene guard on step 3, then finish on step 4.
			const sawGuard = payload.messages.some(m => m.role === 'tool' && String(m.content).includes('Loop guard'));
			if (sawGuard) {
				res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Recovered after loop guard.' } }] }));
			} else {
				res.end(JSON.stringify({
					choices: [{
						message: {
							role: 'assistant',
							content: null,
							tool_calls: [{ id: `c_${turnCounter}`, type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
						},
					}],
				}));
			}
			return;
		}

		const hasToolResult = payload.messages.some(m => m.role === 'tool');
		if (!hasToolResult) {
			res.end(JSON.stringify({
				choices: [{
					message: {
						role: 'assistant',
						content: null,
						tool_calls: [{
							id: 'call_edit_1',
							type: 'function',
							function: {
								name: 'edit_file',
								arguments: JSON.stringify({ path: 'note.txt', target: 'before', replacement: 'after' }),
							},
						}],
					},
				}],
			}));
			return;
		}
		res.end(JSON.stringify({
			choices: [{ message: { role: 'assistant', content: 'Updated note.txt successfully.' } }],
		}));
	});

	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

	try {
		// 1. Direct CLI one-shot end-to-end test (async so mock HTTP server stays responsive!)
		const { stdout: cliOut } = await execFileAsync(
			process.execPath,
			[
				path.join(__dirname, 'cli.mjs'),
				'--cwd', dir,
				'--model', 'mock-ok',
				'--base-url', baseUrl,
				'--api-key', 'sk-mock',
				'-p', 'Update note.txt',
			],
			{ encoding: 'utf8', timeout: 20000 },
		);
		assert.match(cliOut, /Updated note\.txt successfully/);
		assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), 'after');

		// 2. Loop hygiene guard test
		const caps = discoverCapabilities({ cwd: dir, mobiusRoot: null });
		const toolset = createWorkspaceToolset({ cwd: dir, capabilities: caps });
		const messages = [
			{ role: 'system', content: buildSystemPrompt({ cwd: dir, capabilities: caps }) },
			{ role: 'user', content: 'Spin forever' },
		];
		const loopResult = await runAgentTurn({
			modelConfig: { model: 'mock-loop', apiKey: 'sk-mock', baseUrl },
			messages,
			toolset,
			maxSteps: 10,
		});
		assert.match(loopResult.text, /Recovered after loop guard/);
		assert.equal(loopResult.steps, 4);
	} finally {
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('facade ensure-config: creates safe yolo=false config and preserves user edits', () => {
	const dir = makeTempDir('mobius-facade-cfg-');
	try {
		const cliPath = path.join(REPO_ROOT, 'scripts', 'mobius-agent', 'cli.mjs');
		const first = ensureFacadeConfig({ facadeHome: dir, mobiusRoot: REPO_ROOT, cliPath });
		assert.equal(first.created, true);
		assert.equal(first.yolo, false);
		assert.equal(first.registered.length, MOBIUS_FACADE_CLIS.length);

		const created = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));
		assert.equal(created.yolo, false);
		assert.equal(created.clis.mobius.type, 'custom');
		assert.equal(created.clis.mobius.icon, 'facade-aurora');
		assert.deepEqual(created.clis['mobius-reviewer'].args, [cliPath, '--role', 'code-reviewer']);
		assert.equal(created.clis.mobius.env.MOBIUS_ROOT, REPO_ROOT);

		// Simulate user adding JSONC comments, flipping yolo=true, adding claude, disabling mobius-tester, and moving Mobius path
		const customized = `// user comment
{
  "yolo": true,
  "clis": {
    "claude": { "enabled": true, },
    "mobius": {
      "type": "custom",
      "icon": "facade-aurora",
      "program": "/nonexistent/old/node",
      "args": ["/nonexistent/old/scripts/mobius-agent/cli.mjs"],
      "env": { "MOBIUS_ROOT": "/nonexistent/old" }
    },
    "mobius-tester": {
      "type": "custom",
      "enabled": false,
      "program": ${JSON.stringify(process.execPath)},
      "args": [${JSON.stringify(cliPath)}, "--role", "tdd-guide"]
    }
  }
}
`;
		fs.writeFileSync(first.configPath, customized, 'utf8');
		const stripped = JSON.parse(stripJsonCommentsAndTrailingCommas(customized));
		assert.equal(stripped.yolo, true);

		const second = ensureFacadeConfig({ facadeHome: dir, mobiusRoot: REPO_ROOT, cliPath });
		assert.equal(second.created, false);
		assert.equal(second.updated, true);
		const after = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));
		assert.equal(after.yolo, true, 'must preserve user yolo setting');
		assert.equal(after.clis.claude.enabled, true, 'must preserve third-party CLI entries');
		assert.equal(after.clis['mobius-tester'].enabled, false, 'must preserve user enabled=false');
		assert.equal(after.clis.mobius.args[0], cliPath, 'must repair stale mobius cli path');
		assert.equal(after.clis.mobius.program, process.execPath, 'must repair stale node path');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('facade resolve: home isolation and platform compatibility checks', () => {
	const defaultHome = resolveFacadeHome({}, '/tmp/home', 'linux');
	assert.equal(defaultHome, path.join('/tmp/home', '.mobius', 'facade'));

	const customWin = resolveFacadeHome({ FACADE_HOME: 'C:\\custom\\facade' }, 'C:\\Users\\demo', 'win32');
	assert.equal(customWin, path.resolve('C:\\custom\\facade'));

	assert.throws(() => resolveFacadeHome({ FACADE_HOME: '\\relative-drive-path' }, 'C:\\Users\\demo', 'win32'), /absolute path/);
	assert.throws(() => resolveFacadeHome({ FACADE_HOME: 'relative/path' }, '/tmp/home', 'linux'), /absolute path/);

	const win10 = checkPlatformCompatibility({ platform: 'win32', release: '10.0.19045', binDir: null });
	assert.equal(win10.windowsBuild, 19045);
	assert.ok(win10.warnings.length > 0);

	const win11 = checkPlatformCompatibility({ platform: 'win32', release: '10.0.26100', binDir: null });
	assert.equal(win11.windowsBuild, 26100);
	assert.equal(win11.warnings.length, 0);
});

test('cli --doctor returns valid redacted JSON diagnostics', () => {
	const out = execFileSync(process.execPath, [path.join(__dirname, 'cli.mjs'), '--doctor', '--role', 'planner'], {
		encoding: 'utf8',
		cwd: REPO_ROOT,
		timeout: 15000,
	});
	const report = JSON.parse(out);
	assert.equal(report.version, '1.0.0');
	assert.equal(report.requestedRole, 'planner');
	assert.ok(report.skillsCount >= 0);
	assert.ok(report.eccProfilesCount > 0);
	assert.equal(report.roleLoaded?.name, 'planner');
	if (report.model) {
		assert.equal('apiKey' in report.model, false);
	}
});
