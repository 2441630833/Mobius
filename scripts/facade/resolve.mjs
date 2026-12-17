/**
 * Mobius — shared path, home, manifest, and binary resolver for Facade Code.
 * Zero external dependencies; works identically in source checkouts and packaged clients.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function isFile(filePath) {
	try {
		return Boolean(filePath) && fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export function isDir(dirPath) {
	try {
		return Boolean(dirPath) && fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

export function isUsableAbsolutePath(value, platform = process.platform) {
	if (typeof value !== 'string') {
		return false;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return false;
	}
	if (platform === 'win32') {
		// Facade WIN-5/WIN-6: Windows paths must name a drive (C:\) or UNC share (\\host\share).
		return /^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+[\\/][^\\]+/.test(trimmed);
	}
	return path.isAbsolute(trimmed);
}

/**
 * Default isolated Facade home for Mobius (~/.mobius/facade) so Mobius does not
 * collide with a user's standalone ~/.facade installation or default yolo=true.
 * Respects an explicit absolute FACADE_HOME when the caller/user overrides it.
 */
export function resolveFacadeHome(env = process.env, homeDir = os.homedir(), platform = process.platform) {
	const raw = env?.FACADE_HOME;
	if (typeof raw === 'string' && raw.trim() !== '') {
		const trimmed = raw.trim();
		if (isUsableAbsolutePath(trimmed, platform)) {
			return path.resolve(trimmed);
		}
		throw new Error(`FACADE_HOME must be an absolute path (received "${raw}")`);
	}
	return path.join(homeDir, '.mobius', 'facade');
}

export function findMobiusRoot(startDir) {
	const starts = [];
	if (process.env.MOBIUS_ROOT) {
		starts.push(process.env.MOBIUS_ROOT);
	}
	if (startDir) {
		starts.push(startDir);
	}
	starts.push(path.resolve(__dirname, '..', '..'));
	starts.push(process.cwd());

	for (const start of starts) {
		if (!start) {
			continue;
		}
		let cur = path.resolve(start);
		while (true) {
			if (
				isFile(path.join(cur, 'config', 'facade.version')) ||
				isFile(path.join(cur, 'scripts', 'mobius-agent', 'cli.mjs')) ||
				isDir(path.join(cur, 'resources', 'app', 'extensions', 'facade.facadecode')) ||
				isDir(path.join(cur, 'Resources', 'app', 'extensions', 'facade.facadecode'))
			) {
				return cur;
			}
			const parent = path.dirname(cur);
			if (parent === cur) {
				break;
			}
			cur = parent;
		}
	}
	return path.resolve(__dirname, '..', '..');
}

export function loadFacadeManifest(root = findMobiusRoot()) {
	const manifestPath = path.join(root, 'config', 'facade.version');
	if (!isFile(manifestPath)) {
		throw new Error(`Missing Facade version manifest: ${manifestPath}`);
	}
	return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

export function normalizeTarget(platform = process.platform, arch = process.arch) {
	const normalizedPlatform = platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : platform;
	const normalizedArch = arch === 'amd64' || arch === 'x86_64' ? 'x64' : arch === 'aarch64' ? 'arm64' : arch;
	return `${normalizedPlatform}-${normalizedArch}`;
}

export function executableNames(platform = process.platform) {
	return platform === 'win32'
		? { facade: 'facade.exe', facadeMcp: 'facade-mcp.exe' }
		: { facade: 'facade', facadeMcp: 'facade-mcp' };
}

function searchPathForBinary(binName, env = process.env) {
	const pathVar = env.PATH || env.Path || '';
	const dirs = pathVar.split(path.delimiter).filter(Boolean);
	for (const dir of dirs) {
		const candidate = path.join(dir, binName);
		if (isFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

export function resolveFacadeBinaries({
	root = findMobiusRoot(),
	facadeHome = resolveFacadeHome(),
	env = process.env,
	platform = process.platform,
} = {}) {
	const names = executableNames(platform);
	const candidateDirs = [];

	if (env.FACADE_BIN_DIR) {
		candidateDirs.push({ dir: path.resolve(env.FACADE_BIN_DIR), source: 'FACADE_BIN_DIR' });
	}
	if (root) {
		candidateDirs.push(
			{ dir: path.join(root, 'resources', 'app', 'extensions', 'facade.facadecode', 'bin'), source: 'packaged-resources' },
			{ dir: path.join(root, 'Resources', 'app', 'extensions', 'facade.facadecode', 'bin'), source: 'packaged-macos' },
			{ dir: path.join(root, 'tools', 'facade', 'extensions', 'facade.facadecode', 'bin'), source: 'tools-cache' },
			{ dir: path.join(root, 'vscode', 'extensions', 'facade.facadecode', 'bin'), source: 'dev-extension' },
		);
	}
	if (facadeHome) {
		candidateDirs.push({ dir: path.join(facadeHome, 'bin'), source: 'facade-home' });
	}
	candidateDirs.push({ dir: path.join(os.homedir(), '.facade', 'bin'), source: 'default-facade-home' });

	for (const entry of candidateDirs) {
		const facadePath = path.join(entry.dir, names.facade);
		const mcpPath = path.join(entry.dir, names.facadeMcp);
		if (isFile(facadePath) && isFile(mcpPath)) {
			return {
				facade: facadePath,
				facadeMcp: mcpPath,
				binDir: entry.dir,
				source: entry.source,
			};
		}
	}

	const pathFacade = searchPathForBinary(names.facade, env);
	const pathMcp = searchPathForBinary(names.facadeMcp, env);
	if (pathFacade || pathMcp) {
		return {
			facade: pathFacade,
			facadeMcp: pathMcp,
			binDir: pathMcp ? path.dirname(pathMcp) : path.dirname(pathFacade),
			source: 'PATH',
		};
	}

	return {
		facade: null,
		facadeMcp: null,
		binDir: null,
		source: null,
	};
}

export function resolveMobiusAgentCli(root = findMobiusRoot()) {
	const candidates = [
		root ? path.join(root, 'scripts', 'mobius-agent', 'cli.mjs') : null,
		path.resolve(__dirname, '..', 'mobius-agent', 'cli.mjs'),
	];
	for (const candidate of candidates) {
		if (isFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

export function checkPlatformCompatibility({ platform = process.platform, release = os.release(), binDir = null } = {}) {
	const warnings = [];
	let windowsBuild = null;
	if (platform === 'win32') {
		const parts = String(release).split('.');
		const build = Number.parseInt(parts[2] || '', 10);
		if (Number.isFinite(build)) {
			windowsBuild = build;
			if (build < 22000) {
				const hasBundledConpty = binDir && (
					(isFile(path.join(binDir, 'conpty', 'conpty.dll')) && isFile(path.join(binDir, 'conpty', 'OpenConsole.exe'))) ||
					(isFile(path.join(binDir, 'conpty.dll')) && isFile(path.join(binDir, 'OpenConsole.exe')))
				);
				warnings.push(
					hasBundledConpty
						? `Windows build ${build} detected (< 22000 / Windows 11). Facade officially targets Windows 11 / Server 2022+; bundled ConPTY binaries are present, but PTY behavior on Windows 10 should be verified.`
						: `Windows build ${build} detected (< 22000 / Windows 11) and bundled ConPTY binaries were not found beside facade.exe. Facade requires Windows 11 / Server 2022+ ConPTY.`,
				);
			}
		}
	}
	return {
		platform,
		arch: process.arch,
		release,
		windowsBuild,
		supported: true,
		warnings,
	};
}
