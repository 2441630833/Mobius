/**
 * Mobius Agent — workspace-safe coding & capability toolset.
 * Zero external dependencies.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readCapabilityContent, searchCapabilities } from './skills.mjs';

const BLOCKED_SEGMENTS = new Set(['.git']);

function isSensitiveSegment(seg) {
	return BLOCKED_SEGMENTS.has(seg) || seg === '.env' || seg.startsWith('.env.');
}

/**
 * Resolves a workspace-relative path, blocking traversal (`..`), `.git/`, `.env*`,
 * and symlinks that escape the workspace root.
 */
export async function safeWorkspacePath(root, relative = '.', { writing = false } = {}) {
	if (typeof relative !== 'string') {
		throw new Error('Path must be a string');
	}
	const trimmed = relative.trim() || '.';
	if (path.isAbsolute(trimmed)) {
		throw new Error('Path must be workspace-relative, not absolute');
	}
	const segments = trimmed.split(/[\\/]+/).filter(Boolean);
	if (segments.some(seg => seg === '..' || isSensitiveSegment(seg))) {
		throw new Error('Path cannot traverse outside workspace or access .git/.env files');
	}

	const canonicalRoot = await fsp.realpath(root);
	const target = path.resolve(canonicalRoot, trimmed);
	let probe = target;
	while (true) {
		try {
			const resolved = await fsp.realpath(probe);
			const rel = path.relative(canonicalRoot, resolved);
			if (rel.startsWith('..') || path.isAbsolute(rel)) {
				throw new Error('Path escapes workspace through a symlink');
			}
			break;
		} catch (err) {
			if (!writing || err.code !== 'ENOENT') {
				throw err;
			}
			const parent = path.dirname(probe);
			if (parent === probe) {
				break;
			}
			probe = parent;
		}
	}
	return target;
}

export function runShellCommand(command, args, cwd, { signal, timeoutMs = 60000, maxOutput = 48000 } = {}) {
	const actualArgs = Array.isArray(args) ? args.map(String) : [];
	let actualCmd = String(command || '').trim();
	if (!actualCmd) {
		return Promise.reject(new Error('command must be non-empty'));
	}

	let useShell = false;
	if (actualArgs.length === 0 && /\s/.test(actualCmd)) {
		// Allow passing a single shell command line conveniently.
		useShell = true;
	} else if (process.platform === 'win32' && actualCmd === 'npm') {
		const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
		if (fs.existsSync(npmCli)) {
			actualCmd = process.execPath;
			actualArgs.unshift(npmCli);
		}
	}

	return new Promise((resolve, reject) => {
		const child = spawn(actualCmd, actualArgs, {
			cwd,
			shell: useShell,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let output = '';
		let failure = null;

		const killTree = () => {
			if (!child.pid) {
				return;
			}
			if (process.platform === 'win32') {
				spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
					.on('error', () => { try { child.kill(); } catch {} });
			} else {
				try { child.kill('SIGKILL'); } catch {}
			}
		};

		const onAbort = () => {
			failure = new Error('Command cancelled');
			killTree();
		};
		const timer = setTimeout(() => {
			failure = new Error(`Command timed out after ${timeoutMs}ms`);
			killTree();
		}, timeoutMs);

		const append = chunk => {
			output = (output + chunk.toString('utf8')).slice(-maxOutput);
		};
		child.stdout.on('data', append);
		child.stderr.on('data', append);
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
		}

		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		};
		child.on('error', err => {
			cleanup();
			reject(err);
		});
		child.on('close', code => {
			cleanup();
			if (failure) {
				reject(failure);
			} else {
				resolve({ exitCode: code ?? 0, output });
			}
		});
	});
}

async function searchWorkspaceText(rootDir, relDir, query, maxResults = 40) {
	const start = await safeWorkspacePath(rootDir, relDir || '.');
	const needle = String(query || '').toLowerCase();
	if (!needle) {
		throw new Error('query must be non-empty');
	}
	const matches = [];
	const stack = [start];
	const skipDirs = new Set(['.git', 'node_modules', 'dist', 'out', '.build', '.cache']);

	while (stack.length > 0 && matches.length < maxResults) {
		const cur = stack.pop();
		let stat;
		try {
			stat = await fsp.stat(cur);
		} catch {
			continue;
		}
		if (stat.isDirectory()) {
			let entries;
			try {
				entries = await fsp.readdir(cur, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (skipDirs.has(entry.name) || isSensitiveSegment(entry.name)) {
					continue;
				}
				stack.push(path.join(cur, entry.name));
			}
			continue;
		}
		if (!stat.isFile() || stat.size > 512 * 1024) {
			continue;
		}
		let content;
		try {
			content = await fsp.readFile(cur, 'utf8');
		} catch {
			continue;
		}
		if (content.includes('\u0000')) {
			continue;
		}
		const lines = content.split(/\r?\n/);
		const relPath = path.relative(rootDir, cur).replace(/\\/g, '/');
		for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
			if (lines[i].toLowerCase().includes(needle)) {
				matches.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
			}
		}
	}
	return matches;
}

const fnTool = (name, description, properties, required = []) => ({
	type: 'function',
	function: {
		name,
		description,
		parameters: {
			type: 'object',
			properties,
			required,
			additionalProperties: false,
		},
	},
});

export function createWorkspaceToolset({
	cwd,
	capabilities,
	approveCommand = null,
	extraTools = [],
} = {}) {
	const builtInDefinitions = [
		fnTool('list_dir', 'List files and folders in a workspace-relative directory.', {
			path: { type: 'string', description: 'Workspace-relative directory path (default ".").' },
		}),
		fnTool('read_file', 'Read a UTF-8 file from the workspace with optional 1-based line range.', {
			path: { type: 'string', description: 'Workspace-relative file path.' },
			start_line: { type: 'integer', description: 'Optional 1-based starting line.' },
			end_line: { type: 'integer', description: 'Optional 1-based inclusive ending line.' },
		}, ['path']),
		fnTool('write_file', 'Create or overwrite a UTF-8 file in the workspace.', {
			path: { type: 'string', description: 'Workspace-relative file path.' },
			content: { type: 'string', description: 'Complete file contents.' },
		}, ['path', 'content']),
		fnTool('edit_file', 'Replace an exact target string in an existing workspace file.', {
			path: { type: 'string', description: 'Workspace-relative file path.' },
			target: { type: 'string', description: 'Exact existing text to replace.' },
			replacement: { type: 'string', description: 'Replacement text.' },
			replace_all: { type: 'boolean', description: 'Replace every occurrence when true (default false).' },
		}, ['path', 'target', 'replacement']),
		fnTool('search_files', 'Search workspace text files for a case-insensitive substring.', {
			query: { type: 'string', description: 'Text to search for.' },
			path: { type: 'string', description: 'Optional relative directory to scope the search.' },
			max_results: { type: 'integer', description: 'Maximum matching lines to return (default 40).' },
		}, ['query']),
		fnTool('run_command', 'Run a command inside the workspace directory.', {
			command: { type: 'string', description: 'Executable name or shell command string.' },
			args: { type: 'array', items: { type: 'string' }, description: 'Optional argument array.' },
			timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 60000).' },
		}, ['command']),
		fnTool('list_skills', 'Search available Mobius .agents/skills and ECC specialist profiles.', {
			query: { type: 'string', description: 'Optional search keywords.' },
			kind: { type: 'string', enum: ['all', 'skill', 'profile'], description: 'Filter by skill or profile.' },
		}),
		fnTool('load_skill', 'Load the full instructions of a Mobius skill or ECC agent profile.', {
			name: { type: 'string', description: 'Skill or profile name.' },
			kind: { type: 'string', enum: ['skill', 'profile'], description: 'Whether to load a skill or an ECC profile.' },
		}, ['name']),
	];

	const extraByName = new Map(extraTools.map(t => [t.definition.function.name, t]));
	const definitions = [...builtInDefinitions, ...extraTools.map(t => t.definition)];

	async function execute(name, rawArgs, { signal } = {}) {
		const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

		if (extraByName.has(name)) {
			return extraByName.get(name).execute(args, { signal });
		}

		if (name === 'list_dir') {
			const dir = await safeWorkspacePath(cwd, args.path || '.');
			const entries = await fsp.readdir(dir, { withFileTypes: true });
			const formatted = entries
				.filter(e => !isSensitiveSegment(e.name) && e.name !== 'node_modules')
				.slice(0, 300)
				.map(e => (e.isDirectory() ? `${e.name}/` : e.name));
			return JSON.stringify({ entries: formatted });
		}

		if (name === 'read_file') {
			const file = await safeWorkspacePath(cwd, args.path);
			const stat = await fsp.stat(file);
			if (stat.size > 2 * 1024 * 1024) {
				throw new Error('File exceeds 2 MB limit');
			}
			const text = await fsp.readFile(file, 'utf8');
			const lines = text.split(/\r?\n/);
			const start = Math.max(1, Number(args.start_line) || 1);
			const end = Math.min(lines.length, Number(args.end_line) || Math.min(lines.length, start + 399));
			const numbered = lines
				.slice(start - 1, end)
				.map((line, idx) => `${start + idx}: ${line}`)
				.join('\n')
				.slice(0, 32000);
			return `Lines ${start}-${end} of ${lines.length}:\n${numbered}`;
		}

		if (name === 'write_file') {
			if (typeof args.content !== 'string' || args.content.length > 1024 * 1024) {
				throw new Error('content must be a string <= 1 MB');
			}
			const file = await safeWorkspacePath(cwd, args.path, { writing: true });
			await fsp.mkdir(path.dirname(file), { recursive: true });
			await fsp.writeFile(file, args.content, 'utf8');
			return JSON.stringify({ status: 'written', path: args.path, bytes: Buffer.byteLength(args.content, 'utf8') });
		}

		if (name === 'edit_file') {
			if (typeof args.target !== 'string' || args.target.length === 0) {
				throw new Error('target must be a non-empty string');
			}
			if (typeof args.replacement !== 'string') {
				throw new Error('replacement must be a string');
			}
			const file = await safeWorkspacePath(cwd, args.path, { writing: true });
			const before = await fsp.readFile(file, 'utf8');
			const occurrences = before.split(args.target).length - 1;
			if (occurrences === 0) {
				throw new Error('target text was not found in file');
			}
			if (occurrences > 1 && !args.replace_all) {
				throw new Error(`target matched ${occurrences} times; include more context or set replace_all=true`);
			}
			const after = args.replace_all ? before.split(args.target).join(args.replacement) : before.replace(args.target, args.replacement);
			await fsp.writeFile(file, after, 'utf8');
			return JSON.stringify({ status: 'edited', path: args.path, replacements: args.replace_all ? occurrences : 1 });
		}

		if (name === 'search_files') {
			const matches = await searchWorkspaceText(cwd, args.path || '.', args.query, Math.min(100, Number(args.max_results) || 40));
			return matches.length > 0 ? matches.join('\n') : 'No matches found.';
		}

		if (name === 'run_command') {
			if (typeof approveCommand === 'function') {
				const approved = await approveCommand(args.command, args.args || []);
				if (!approved) {
					return JSON.stringify({ status: 'denied', message: 'Command execution denied by user' });
				}
			}
			const timeoutMs = Math.min(300000, Math.max(1000, Number(args.timeout_ms) || 60000));
			const res = await runShellCommand(args.command, args.args || [], cwd, { signal, timeoutMs });
			return JSON.stringify(res);
		}

		if (name === 'list_skills') {
			const hits = searchCapabilities(capabilities, args.query || '', { kind: args.kind || 'all', limit: 20 });
			return JSON.stringify({ count: hits.length, items: hits });
		}

		if (name === 'load_skill') {
			const kind = args.kind === 'profile' ? 'profile' : 'skill';
			const map = kind === 'profile' ? capabilities.profiles : capabilities.skills;
			const entry = map.get(args.name) || (kind === 'skill' ? capabilities.profiles.get(args.name) : capabilities.skills.get(args.name));
			if (!entry) {
				throw new Error(`Capability "${args.name}" not found`);
			}
			const loaded = readCapabilityContent(entry);
			return `# ${loaded.name} (${loaded.kind}, ${loaded.source})\n\n${loaded.content}`;
		}

		throw new Error(`Unknown tool: ${name}`);
	}

	return { definitions, execute };
}
