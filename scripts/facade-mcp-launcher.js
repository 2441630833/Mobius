#!/usr/bin/env node
/**
 * Mobius — Facade Code MCP Guest launcher.
 *
 * Bridges VS Code / Continue / DeepSeek Harness MCP clients to Facade Framework's
 * stdio MCP server (`facade-mcp`):
 *   1. Isolates Mobius's Facade home (`~/.mobius/facade` unless `FACADE_HOME` is set).
 *   2. Idempotently ensures `<FACADE_HOME>/facade.json` has `yolo: false` (on fresh
 *      init) and registers Mobius's built-in `mobius*` custom CLIs.
 *   3. Locates `facade` / `facade-mcp` across packaged extensions, tools/facade,
 *      dev extensions, FACADE_HOME/bin, or PATH.
 *   4. Ensures the local Facade daemon is awake for `FACADE_HOME` and execs
 *      `facade-mcp` with inherited stdio.
 *   5. If binaries are not installed yet, hands off cleanly to
 *      `scripts/facade-mcp-fallback.js` (zero silent failure; never downloads on IDE startup).
 *
 * Run `node scripts/facade-mcp-launcher.js --self-test` to validate both fallback
 * and (when installed) live `facade-mcp` JSON-RPC round-trips in an isolated temp home.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn, spawnSync } = require('node:child_process');

const EXPECTED_TOOLS = [
	'start_agent',
	'list_agents',
	'stop_agent',
	'send_message',
	'read_messages',
	'read_screen',
	'type_text',
	'press_keys',
];

function parseJsonLines(text) {
	const out = [];
	for (const line of String(text || '').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			// Ignore non-JSON stderr noise if any.
		}
	}
	return out;
}

function buildRoundTripInput() {
	return [
		JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'mobius-self-test', version: '1.0.0' },
			},
		}),
		JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
		JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
	].join('\n') + '\n';
}

function inspectMcpRoundTrip(stdout) {
	const messages = parseJsonLines(stdout);
	const byId = new Map(messages.filter(m => m && m.id != null).map(m => [m.id, m]));
	const init = byId.get(1);
	const list = byId.get(2);
	const tools = ((list && list.result && list.result.tools) || []).map(t => t.name);
	const missing = EXPECTED_TOOLS.filter(name => !tools.includes(name));
	return {
		ok: Boolean(init && init.result && missing.length === 0),
		serverInfo: init && init.result ? init.result.serverInfo : null,
		protocolVersion: init && init.result ? init.result.protocolVersion : null,
		toolCount: tools.length,
		tools,
		missing,
	};
}

function ensureDaemonAwake(facadeBin, env) {
	if (!facadeBin || !fs.existsSync(facadeBin)) {
		return;
	}
	// Quick probe: if daemon already responds, do not spawn a duplicate startup.
	const status = spawnSync(facadeBin, ['status'], {
		env,
		encoding: 'utf8',
		timeout: 5000,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	if (status.status === 0 && /daemon/i.test(status.stdout || '') && !/not running|no daemon|stopped/i.test(status.stdout || '')) {
		return;
	}
	spawnSync(facadeBin, ['daemon', '--detach'], {
		env,
		encoding: 'utf8',
		timeout: 15000,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

async function loadHelpers() {
	const resolveMod = await import(pathToFileURL(path.join(__dirname, 'facade', 'resolve.mjs')).href);
	const configMod = await import(pathToFileURL(path.join(__dirname, 'facade', 'ensure-config.mjs')).href);
	return { resolveMod, configMod };
}

function handOffToFallback(reason, extraEnv = {}) {
	const fallback = path.join(__dirname, 'facade-mcp-fallback.js');
	if (!fs.existsSync(fallback)) {
		process.stderr.write(`facade-mcp-launcher: ${reason}; fallback missing — run \`npm run facade:setup\`.\n`);
		process.exit(1);
	}
	process.stderr.write(`facade-mcp-launcher: ${reason} — starting diagnostic fallback server.\n`);
	const child = spawn(process.execPath, [fallback, ...process.argv.slice(2)], {
		stdio: 'inherit',
		env: { ...process.env, ...extraEnv, FACADE_MCP_FALLBACK_REASON: reason },
		windowsHide: true,
	});
	child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}

async function runSelfTest() {
	const { resolveMod, configMod } = await loadHelpers();
	const root = resolveMod.findMobiusRoot();
	const facadeHome = resolveMod.resolveFacadeHome();
	const bins = resolveMod.resolveFacadeBinaries({ root, facadeHome });
	const compat = resolveMod.checkPlatformCompatibility({ binDir: bins.binDir });
	const fallback = path.join(__dirname, 'facade-mcp-fallback.js');

	const report = {
		ok: false,
		mobius_root: root,
		facade_home: facadeHome,
		binaries: bins,
		compat,
		fallback_round_trip: null,
		live_round_trip: null,
	};

	const fbRes = spawnSync(process.execPath, [fallback], {
		input: buildRoundTripInput(),
		encoding: 'utf8',
		timeout: 30000,
		windowsHide: true,
		env: { ...process.env, FACADE_HOME: facadeHome, FACADE_MCP_FALLBACK_REASON: 'self-test' },
	});
	report.fallback_round_trip = {
		...inspectMcpRoundTrip(fbRes.stdout),
		exit_code: fbRes.status,
		stderr: (fbRes.stderr || '').trim() || undefined,
	};

	if (bins.facade && bins.facadeMcp) {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-facade-selftest-'));
		const testEnv = { ...process.env, FACADE_HOME: tmpHome };
		delete testEnv.FACADE_AGENT;
		try {
			configMod.ensureFacadeConfig({ facadeHome: tmpHome, mobiusRoot: root });
			ensureDaemonAwake(bins.facade, testEnv);
			const liveRes = spawnSync(bins.facadeMcp, [], {
				input: buildRoundTripInput(),
				encoding: 'utf8',
				timeout: 30000,
				windowsHide: true,
				env: testEnv,
			});
			report.live_round_trip = {
				...inspectMcpRoundTrip(liveRes.stdout),
				exit_code: liveRes.status,
				stderr: (liveRes.stderr || '').trim() || undefined,
			};
		} finally {
			// Facade daemon auto-exits after its idle window with no active agents/clients.
			try {
				fs.rmSync(tmpHome, { recursive: true, force: true });
			} catch {
				// Windows may briefly hold daemon log handles until idle exit.
			}
		}
	}

	report.ok = Boolean(
		report.fallback_round_trip.ok &&
		(!bins.facadeMcp || (report.live_round_trip && report.live_round_trip.ok)),
	);
	process.stdout.write(JSON.stringify(report, null, 2) + '\n');
	process.exit(report.ok ? 0 : 1);
}

async function main() {
	if (process.argv.includes('--self-test')) {
		await runSelfTest();
		return;
	}

	const { resolveMod, configMod } = await loadHelpers();
	const root = resolveMod.findMobiusRoot();
	let facadeHome;
	try {
		facadeHome = resolveMod.resolveFacadeHome();
	} catch (err) {
		handOffToFallback(err.message);
		return;
	}

	try {
		configMod.ensureFacadeConfig({ facadeHome, mobiusRoot: root });
	} catch (err) {
		process.stderr.write(`facade-mcp-launcher: warning: could not ensure facade.json: ${err.message}\n`);
	}

	const bins = resolveMod.resolveFacadeBinaries({ root, facadeHome });
	if (!bins.facadeMcp) {
		handOffToFallback('facade-mcp binary not found (run `npm run facade:setup`)', { FACADE_HOME: facadeHome });
		return;
	}

	const childEnv = { ...process.env, FACADE_HOME: facadeHome };
	if (process.env.MOBIUS_FACADE_FORCE_GUEST === '1') {
		delete childEnv.FACADE_AGENT;
	}
	if (bins.facade) {
		ensureDaemonAwake(bins.facade, childEnv);
	}

	const child = spawn(bins.facadeMcp, process.argv.slice(2), {
		stdio: 'inherit',
		env: childEnv,
		windowsHide: true,
	});
	child.on('error', err => {
		handOffToFallback(`failed to spawn ${bins.facadeMcp}: ${err.message}`, { FACADE_HOME: facadeHome });
	});
	child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}

main().catch(err => {
	process.stderr.write(`facade-mcp-launcher: fatal: ${err.message}\n`);
	process.exit(1);
});
