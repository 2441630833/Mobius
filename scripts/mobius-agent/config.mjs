/**
 * Mobius Agent — automatic model & credential discovery.
 *
 * Reuses Mobius's existing configuration so users never re-enter API keys:
 *   1. Explicit CLI flags / process environment (`AI_*` or `OPENAI_*`)
 *   2. Workspace `.env` or Mobius repo `.env` (supports INI `[profile]` sections + `AI_ACTIVE_PROFILE`)
 *   3. `~/.continue/config.yaml` (+ `~/.continue/.env` for `${{ secrets.* }}`)
 *
 * Never logs or exposes API keys. Enforces HTTPS or loopback HTTP endpoints.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function stripQuotes(value) {
	const trimmed = String(value ?? '').trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

export function validateEndpointUrl(rawUrl) {
	const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
	if (!cleaned) {
		throw new Error('Model base URL is empty');
	}
	const parsed = new URL(cleaned);
	const isLocalHttp =
		parsed.protocol === 'http:' &&
		['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
	if (parsed.protocol !== 'https:' && !isLocalHttp) {
		throw new Error(`Model endpoint must use HTTPS or loopback HTTP (got ${parsed.protocol}//${parsed.hostname})`);
	}
	return cleaned;
}

export function parseSimpleDotEnv(text) {
	const map = {};
	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#') || line.startsWith('[')) {
			continue;
		}
		const eq = line.indexOf('=');
		if (eq <= 0) {
			continue;
		}
		const key = line.slice(0, eq).trim();
		const val = stripQuotes(line.slice(eq + 1));
		map[key] = val;
	}
	return map;
}

/**
 * Parses Mobius's `.env` format supporting top-level keys + `[profile]` INI sections.
 */
export function parseMobiusEnv(text) {
	const top = {};
	const profiles = {};
	let currentSection = null;

	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) {
			continue;
		}
		const secMatch = line.match(/^\[([^\]]+)\]$/);
		if (secMatch) {
			currentSection = secMatch[1].trim();
			if (!profiles[currentSection]) {
				profiles[currentSection] = {};
			}
			continue;
		}
		const eq = line.indexOf('=');
		if (eq <= 0) {
			continue;
		}
		const key = line.slice(0, eq).trim();
		const val = stripQuotes(line.slice(eq + 1));
		if (currentSection) {
			profiles[currentSection][key] = val;
		} else {
			top[key] = val;
		}
	}

	return {
		activeProfile: top.AI_ACTIVE_PROFILE || null,
		top,
		profiles,
	};
}

function entryFromEnvDict(dict, source, profile) {
	if (!dict) {
		return null;
	}
	const model = (dict.AI_MODEL || dict.OPENAI_MODEL || '').trim();
	const apiKey = (dict.AI_API_KEY || dict.OPENAI_API_KEY || '').trim();
	const baseUrl = (dict.AI_BASE_URL || dict.OPENAI_BASE_URL || '').trim();
	if (!model || !apiKey || !baseUrl) {
		return null;
	}
	return {
		model,
		apiKey,
		baseUrl: validateEndpointUrl(baseUrl),
		provider: (dict.AI_PROVIDER || 'openai').trim(),
		source,
		profile: profile || null,
	};
}

/**
 * Lightweight zero-dependency parser for the `models:` list in `~/.continue/config.yaml`.
 */
export function parseContinueConfigYaml(yamlText, secrets = {}) {
	const lines = String(yamlText || '').split(/\r?\n/);
	const entries = [];
	let inModels = false;
	let current = null;
	let inRoles = false;

	const resolveSecret = raw => {
		const stripped = stripQuotes(raw);
		return stripped.replace(/\$\{\{\s*secrets\.([A-Za-z0-9_.-]+)\s*\}\}/g, (_, k) => secrets[k] ?? '');
	};

	const flush = () => {
		if (current) {
			entries.push(current);
			current = null;
		}
		inRoles = false;
	};

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		const indent = rawLine.length - rawLine.trimStart().length;

		if (indent === 0) {
			flush();
			inModels = trimmed === 'models:';
			continue;
		}
		if (!inModels) {
			continue;
		}

		const itemStart = rawLine.match(/^\s*-\s+(.*)$/);
		if (itemStart && indent <= 4) {
			if (inRoles && indent >= 4 && current && !itemStart[1].includes(':')) {
				current.roles.push(stripQuotes(itemStart[1]));
				continue;
			}
			flush();
			current = { roles: [] };
			const rest = itemStart[1].trim();
			const kv = rest.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
			if (kv) {
				current[kv[1]] = resolveSecret(kv[2]);
			}
			continue;
		}

		if (!current) {
			continue;
		}

		if (inRoles && /^\s*-\s+/.test(rawLine)) {
			const val = rawLine.replace(/^\s*-\s+/, '').trim();
			current.roles.push(stripQuotes(val));
			continue;
		}

		const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (kv) {
			const [, key, rawVal] = kv;
			if (key === 'roles') {
				inRoles = true;
				if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
					const items = rawVal.slice(1, -1).split(',').map(s => stripQuotes(s)).filter(Boolean);
					current.roles.push(...items);
					inRoles = false;
				}
			} else {
				inRoles = false;
				current[key] = resolveSecret(rawVal);
			}
		}
	}
	flush();

	return entries.filter(e => {
		if (!e.model || !e.apiKey || !e.apiBase) {
			return false;
		}
		if (e.provider === 'transformers.js') {
			return false;
		}
		if (e.roles.length > 0 && !e.roles.includes('chat') && !e.roles.includes('edit') && e.roles.includes('embed')) {
			return false;
		}
		return true;
	});
}

function tryLoadFromEnvFile(filePath, requestedProfile) {
	if (!filePath || !fs.existsSync(filePath)) {
		return null;
	}
	const parsed = parseMobiusEnv(fs.readFileSync(filePath, 'utf8'));

	// 1. Explicitly requested profile
	if (requestedProfile && parsed.profiles[requestedProfile]) {
		const hit = entryFromEnvDict(parsed.profiles[requestedProfile], filePath, requestedProfile);
		if (hit) {
			return hit;
		}
	}
	// 2. Active profile from AI_ACTIVE_PROFILE
	if (parsed.activeProfile && parsed.profiles[parsed.activeProfile]) {
		const hit = entryFromEnvDict(parsed.profiles[parsed.activeProfile], filePath, parsed.activeProfile);
		if (hit) {
			return hit;
		}
	}
	// 3. Top-level flat keys
	const topHit = entryFromEnvDict(parsed.top, filePath, 'default');
	if (topHit) {
		return topHit;
	}
	// 4. First complete profile in the file
	for (const [name, dict] of Object.entries(parsed.profiles)) {
		const hit = entryFromEnvDict(dict, filePath, name);
		if (hit) {
			return hit;
		}
	}
	return null;
}

export function resolveModelConfig({
	cwd = process.cwd(),
	mobiusRoot = null,
	env = process.env,
	homeDir = os.homedir(),
	cliModel = null,
	cliBaseUrl = null,
	cliApiKey = null,
	envProfile = null,
} = {}) {
	// Start from file-backed defaults so partial CLI flags (like --model) can override them cleanly.
	let baseConfig = null;

	const envHit = entryFromEnvDict(env, 'environment', env.AI_ACTIVE_PROFILE || null);
	if (envHit) {
		baseConfig = envHit;
	}

	if (!baseConfig && cwd) {
		baseConfig = tryLoadFromEnvFile(path.join(cwd, '.env'), envProfile);
	}
	if (!baseConfig && mobiusRoot && path.resolve(mobiusRoot) !== path.resolve(cwd || '')) {
		baseConfig = tryLoadFromEnvFile(path.join(mobiusRoot, '.env'), envProfile);
	}

	if (!baseConfig && homeDir) {
		const continueDir = path.join(homeDir, '.continue');
		const configYaml = path.join(continueDir, 'config.yaml');
		if (fs.existsSync(configYaml)) {
			const secretsPath = path.join(continueDir, '.env');
			const secrets = fs.existsSync(secretsPath) ? parseSimpleDotEnv(fs.readFileSync(secretsPath, 'utf8')) : {};
			const models = parseContinueConfigYaml(fs.readFileSync(configYaml, 'utf8'), secrets);
			const chosen = envProfile
				? models.find(m => m.name === envProfile || m.model === envProfile) || models[0]
				: models[0];
			if (chosen) {
				baseConfig = {
					model: chosen.model,
					apiKey: chosen.apiKey,
					baseUrl: validateEndpointUrl(chosen.apiBase),
					provider: chosen.provider || 'openai',
					source: configYaml,
					profile: chosen.name || null,
				};
			}
		}
	}

	const model = (cliModel || env.AI_MODEL || env.OPENAI_MODEL || baseConfig?.model || '').trim();
	const apiKey = (cliApiKey || env.AI_API_KEY || env.OPENAI_API_KEY || baseConfig?.apiKey || '').trim();
	const rawBase = (cliBaseUrl || env.AI_BASE_URL || env.OPENAI_BASE_URL || baseConfig?.baseUrl || '').trim();

	if (!model || !apiKey || !rawBase) {
		const missing = [];
		if (!model) missing.push('model (AI_MODEL)');
		if (!apiKey) missing.push('apiKey (AI_API_KEY)');
		if (!rawBase) missing.push('baseUrl (AI_BASE_URL)');
		throw new Error(
			`Mobius model configuration incomplete (missing: ${missing.join(', ')}). ` +
			'Configure a provider in Mobius Settings, set .env, or pass AI_MODEL/AI_API_KEY/AI_BASE_URL.',
		);
	}

	return {
		model,
		apiKey,
		baseUrl: validateEndpointUrl(rawBase),
		provider: baseConfig?.provider || env.AI_PROVIDER || 'openai',
		source: cliModel || cliBaseUrl || cliApiKey ? 'cli+config' : (baseConfig?.source || 'environment'),
		profile: envProfile || baseConfig?.profile || null,
	};
}

export function redactModelConfig(config) {
	if (!config) {
		return null;
	}
	return {
		model: config.model,
		baseUrl: config.baseUrl,
		provider: config.provider,
		profile: config.profile,
		source: config.source,
		apiKeyConfigured: Boolean(config.apiKey),
	};
}
