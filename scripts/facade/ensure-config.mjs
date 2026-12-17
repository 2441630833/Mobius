#!/usr/bin/env node
/**
 * Mobius — idempotent Facade Framework settings provisioner (<FACADE_HOME>/facade.json).
 *
 * - Safe default: initializes `yolo: false` when creating a new facade.json.
 * - Registers Mobius's built-in custom CLIs (`mobius` plus ECC specialist roles) so
 *   Facade's Agent Panel works out of the box using Mobius's configured model even
 *   when no third-party AI CLI (Claude Code, Codex, etc.) is installed.
 * - Never overwrites user-modified settings (yolo, names, third-party CLIs, disabled flags).
 * - Never writes API keys or secrets into facade.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findMobiusRoot, isFile, resolveFacadeHome, resolveMobiusAgentCli } from './resolve.mjs';

export const MOBIUS_FACADE_CLIS = [
	{ key: 'mobius', icon: 'facade-aurora', role: null },
	{ key: 'mobius-planner', icon: 'facade-sky', role: 'planner' },
	{ key: 'mobius-architect', icon: 'facade-violet', role: 'architect' },
	{ key: 'mobius-reviewer', icon: 'facade-ocean', role: 'code-reviewer' },
	{ key: 'mobius-tester', icon: 'facade-green', role: 'tdd-guide' },
];

/**
 * Minimal zero-dependency JSONC stripper (// line comments, block comments, trailing commas)
 * preserving string literals verbatim. Facade allows JSONC in facade.json.
 */
export function stripJsonCommentsAndTrailingCommas(text) {
	let out = '';
	let i = 0;
	const n = text.length;
	let inString = false;
	let escaped = false;

	while (i < n) {
		const ch = text[i];
		const next = i + 1 < n ? text[i + 1] : '';
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			i++;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < n && text[i] !== '\n') {
				i++;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i + 1 < n && !(text[i] === '*' && text[i + 1] === '/')) {
				i++;
			}
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}

	// Remove trailing commas before } or ] outside strings.
	let cleaned = '';
	inString = false;
	escaped = false;
	for (let j = 0; j < out.length; j++) {
		const ch = out[j];
		if (inString) {
			cleaned += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			cleaned += ch;
			continue;
		}
		if (ch === ',') {
			let k = j + 1;
			while (k < out.length && /\s/.test(out[k])) {
				k++;
			}
			if (out[k] === '}' || out[k] === ']') {
				continue;
			}
		}
		cleaned += ch;
	}
	return cleaned;
}

function isManagedMobiusEntry(entry) {
	if (!entry || typeof entry !== 'object' || entry.type !== 'custom') {
		return false;
	}
	if (!Array.isArray(entry.args) || typeof entry.args[0] !== 'string') {
		return false;
	}
	const normalized = entry.args[0].replace(/\\/g, '/');
	return normalized.endsWith('/scripts/mobius-agent/cli.mjs') || normalized === 'scripts/mobius-agent/cli.mjs';
}

function buildEntry({ icon, role, nodePath, cliPath, mobiusRoot }) {
	const args = role ? [cliPath, '--role', role] : [cliPath];
	const entry = {
		type: 'custom',
		icon,
		program: nodePath,
		args,
	};
	if (mobiusRoot) {
		entry.env = { MOBIUS_ROOT: mobiusRoot };
	}
	return entry;
}

function atomicWriteJson(filePath, value) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const payload = JSON.stringify(value, null, 2) + '\n';
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, payload, 'utf8');
	try {
		fs.renameSync(tmp, filePath);
	} catch {
		fs.writeFileSync(filePath, payload, 'utf8');
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore cleanup error
		}
	}
}

export function ensureFacadeConfig({
	facadeHome = resolveFacadeHome(),
	mobiusRoot = findMobiusRoot(),
	nodePath = process.execPath,
	cliPath = resolveMobiusAgentCli(mobiusRoot),
	defaultYolo = false,
} = {}) {
	if (!cliPath) {
		throw new Error('Cannot locate scripts/mobius-agent/cli.mjs to register in facade.json');
	}
	fs.mkdirSync(facadeHome, { recursive: true });
	const configPath = path.join(facadeHome, 'facade.json');
	const existed = isFile(configPath);
	let config;

	if (existed) {
		const raw = fs.readFileSync(configPath, 'utf8');
		let parsed;
		try {
			parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
		} catch (err) {
			return {
				configPath,
				created: false,
				updated: false,
				skippedReason: `existing facade.json is not valid JSON/JSONC (${err.message}); leaving untouched`,
			};
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {
				configPath,
				created: false,
				updated: false,
				skippedReason: 'existing facade.json root is not an object; leaving untouched',
			};
		}
		config = parsed;
	} else {
		config = {
			yolo: Boolean(defaultYolo),
			clis: {},
		};
	}

	if (!config.clis || typeof config.clis !== 'object' || Array.isArray(config.clis)) {
		if (existed && config.clis !== undefined) {
			return {
				configPath,
				created: false,
				updated: false,
				skippedReason: 'existing facade.json has non-object clis; leaving untouched',
			};
		}
		config.clis = {};
	}

	let changed = !existed;
	const registered = [];

	for (const spec of MOBIUS_FACADE_CLIS) {
		const existing = config.clis[spec.key];
		if (!existing) {
			config.clis[spec.key] = buildEntry({
				icon: spec.icon,
				role: spec.role,
				nodePath,
				cliPath,
				mobiusRoot,
			});
			changed = true;
			registered.push(spec.key);
			continue;
		}

		// Preserve user customizations; only repair stale paths on Mobius-managed entries.
		if (isManagedMobiusEntry(existing)) {
			let entryChanged = false;
			const nextArgs = [...existing.args];
			if (!isFile(nextArgs[0]) && nextArgs[0] !== cliPath) {
				nextArgs[0] = cliPath;
				entryChanged = true;
			}
			if (!isFile(existing.program) && existing.program !== nodePath) {
				existing.program = nodePath;
				entryChanged = true;
			}
			if (mobiusRoot) {
				const prevEnv = existing.env && typeof existing.env === 'object' ? { ...existing.env } : {};
				if (!prevEnv.MOBIUS_ROOT || !fs.existsSync(prevEnv.MOBIUS_ROOT)) {
					prevEnv.MOBIUS_ROOT = mobiusRoot;
					existing.env = prevEnv;
					entryChanged = true;
				}
			}
			if (entryChanged) {
				existing.args = nextArgs;
				changed = true;
				registered.push(spec.key);
			}
		}
	}

	if (changed) {
		atomicWriteJson(configPath, config);
	}

	return {
		configPath,
		facadeHome,
		created: !existed,
		updated: existed && changed,
		registered,
		yolo: config.yolo,
	};
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const args = process.argv.slice(2);
	const quiet = args.includes('--quiet');
	const homeIdx = args.indexOf('--home');
	const facadeHome = homeIdx >= 0 && args[homeIdx + 1] ? path.resolve(args[homeIdx + 1]) : resolveFacadeHome();
	try {
		const result = ensureFacadeConfig({ facadeHome });
		if (!quiet) {
			console.log(JSON.stringify(result, null, 2));
		}
	} catch (err) {
		if (!quiet) {
			console.error(`[facade:config] ${err.message}`);
		}
		process.exit(1);
	}
}
