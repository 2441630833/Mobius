/**
 * Mobius Agent — `.agents/skills/` and ECC (Everything Claude Code) specialist profile loader.
 * Zero external dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';

function parseFrontmatter(markdown) {
	const match = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) {
		return { meta: {}, body: String(markdown || '') };
	}
	const meta = {};
	for (const line of match[1].split(/\r?\n/)) {
		const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
		if (kv) {
			meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
		}
	}
	return { meta, body: match[2] };
}

export function resolveEccRoot({ cwd = process.cwd(), mobiusRoot = null, env = process.env } = {}) {
	const candidates = [
		env.MOBIUS_ECC_ROOT,
		mobiusRoot ? path.join(mobiusRoot, 'resources', 'mobius-ecc') : null,
		mobiusRoot ? path.join(mobiusRoot, 'Resources', 'mobius-ecc') : null,
		mobiusRoot ? path.join(mobiusRoot, 'ECC') : null,
		cwd ? path.join(cwd, 'resources', 'mobius-ecc') : null,
		cwd ? path.join(cwd, 'ECC') : null,
	];
	for (const dir of candidates) {
		if (dir && fs.existsSync(path.join(dir, 'agents'))) {
			return path.resolve(dir);
		}
	}
	return null;
}

function collectSkillsFromDir(rootDir, source, outMap) {
	if (!rootDir || !fs.existsSync(rootDir)) {
		return;
	}
	const stack = [rootDir];
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name === '.git' || entry.name === 'node_modules') {
				continue;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile() && entry.name === 'SKILL.md') {
				try {
					const raw = fs.readFileSync(full, 'utf8');
					const { meta } = parseFrontmatter(raw);
					const name = meta.name || path.basename(path.dirname(full));
					if (!outMap.has(name)) {
						outMap.set(name, {
							name,
							kind: 'skill',
							source,
							description: meta.description || '',
							filePath: full,
						});
					}
				} catch {
					// Skip unreadable skill files.
				}
			}
		}
	}
}

function collectEccProfiles(eccRoot, outMap) {
	if (!eccRoot) {
		return;
	}
	const agentsDir = path.join(eccRoot, 'agents');
	if (!fs.existsSync(agentsDir)) {
		return;
	}
	for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.md')) {
			continue;
		}
		const full = path.join(agentsDir, entry.name);
		const fallbackName = entry.name.replace(/\.md$/i, '');
		try {
			const raw = fs.readFileSync(full, 'utf8');
			const { meta } = parseFrontmatter(raw);
			const name = meta.name || fallbackName;
			outMap.set(name, {
				name,
				kind: 'profile',
				source: 'ecc',
				description: meta.description || '',
				filePath: full,
			});
		} catch {
			// Skip unreadable profile files.
		}
	}
}

export function discoverCapabilities({ cwd = process.cwd(), mobiusRoot = null, env = process.env } = {}) {
	const skills = new Map();
	const profiles = new Map();
	const eccRoot = resolveEccRoot({ cwd, mobiusRoot, env });

	// Priority: workspace .agents/skills -> mobius repo .agents/skills -> ECC skills
	if (cwd) {
		collectSkillsFromDir(path.join(cwd, '.agents', 'skills'), 'workspace', skills);
	}
	if (mobiusRoot && path.resolve(mobiusRoot) !== path.resolve(cwd || '')) {
		collectSkillsFromDir(path.join(mobiusRoot, '.agents', 'skills'), 'mobius', skills);
	}
	if (eccRoot) {
		collectSkillsFromDir(path.join(eccRoot, 'skills'), 'ecc', skills);
		collectEccProfiles(eccRoot, profiles);
	}

	return { skills, profiles, eccRoot };
}

export function readCapabilityContent(entry, maxChars = 24000) {
	if (!entry || !entry.filePath || !fs.existsSync(entry.filePath)) {
		return null;
	}
	const raw = fs.readFileSync(entry.filePath, 'utf8');
	const { meta, body } = parseFrontmatter(raw);
	return {
		...entry,
		meta,
		content: body.trim().slice(0, maxChars),
	};
}

export function loadRoleProfile(capabilities, roleName) {
	if (!roleName) {
		return null;
	}
	const key = String(roleName).trim().toLowerCase();
	const exact = capabilities.profiles.get(roleName) || capabilities.profiles.get(key);
	if (exact) {
		return readCapabilityContent(exact, 16000);
	}
	for (const [name, entry] of capabilities.profiles.entries()) {
		if (name.toLowerCase() === key) {
			return readCapabilityContent(entry, 16000);
		}
	}
	return null;
}

export function searchCapabilities(capabilities, query = '', { kind = 'all', limit = 15 } = {}) {
	const q = String(query || '').trim().toLowerCase();
	const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
	const items = [];
	if (kind === 'all' || kind === 'skill') {
		items.push(...capabilities.skills.values());
	}
	if (kind === 'all' || kind === 'profile') {
		items.push(...capabilities.profiles.values());
	}

	const scored = items
		.map(item => {
			if (tokens.length === 0) {
				const boost = item.source === 'workspace' ? 3 : item.source === 'mobius' ? 2 : 1;
				return { item, score: boost };
			}
			const haystack = `${item.name} ${item.description}`.toLowerCase();
			let score = 0;
			for (const tok of tokens) {
				if (item.name.toLowerCase().includes(tok)) score += 5;
				if (haystack.includes(tok)) score += 2;
			}
			return { item, score };
		})
		.filter(x => x.score > 0)
		.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
		.slice(0, limit);

	return scored.map(x => ({
		name: x.item.name,
		kind: x.item.kind,
		source: x.item.source,
		description: x.item.description,
	}));
}
