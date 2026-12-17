#!/usr/bin/env node
/**
 * Mobius — Facade Code dev setup script (`npm run facade:setup`).
 *
 * 1. Downloads and SHA-256 verifies pinned Facade Extension + Window Component VSIXs
 *    from config/facade.version into tools/facade/cache/ (gitignored).
 * 2. Extracts both extensions into tools/facade/extensions/.
 * 3. Links/copies them into vscode/extensions/ for dev mode (`npm start`) and adds
 *    local exclude entries under .git/modules/vscode/info/exclude so the vscode
 *    submodule remains clean in `git status`.
 * 4. Provisions Mobius's isolated FACADE_HOME (~/.mobius/facade/facade.json) with
 *    safe `yolo: false` and Mobius's built-in `mobius*` custom CLIs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ensureVerifiedVsix, extractVsixExtension } from './facade/archive.mjs';
import { ensureFacadeConfig } from './facade/ensure-config.mjs';
import {
	checkPlatformCompatibility,
	executableNames,
	findMobiusRoot,
	isDir,
	isFile,
	loadFacadeManifest,
	normalizeTarget,
	resolveFacadeHome,
} from './facade/resolve.mjs';

function ensureGitExclude(repoRoot, patterns) {
	const vscodeDir = path.join(repoRoot, 'vscode');
	if (!isDir(vscodeDir)) {
		return;
	}
	let gitDir = null;
	try {
		const raw = execFileSync('git', ['-C', vscodeDir, 'rev-parse', '--git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
		gitDir = path.isAbsolute(raw) ? raw : path.resolve(vscodeDir, raw);
	} catch {
		return;
	}
	const excludeFile = path.join(gitDir, 'info', 'exclude');
	fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
	const current = isFile(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
	const existingLines = new Set(current.split(/\r?\n/).map(line => line.trim()));
	const missing = patterns.filter(p => !existingLines.has(p));
	if (missing.length > 0) {
		const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
		fs.appendFileSync(excludeFile, `${prefix}# Mobius dev-mode Facade extensions (managed by scripts/setup-facade.mjs)\n${missing.join('\n')}\n`, 'utf8');
	}
}

export async function setupFacade({
	root = findMobiusRoot(),
	target = normalizeTarget(),
	linkDev = true,
	facadeHome = resolveFacadeHome(),
	log = console.log,
} = {}) {
	const manifest = loadFacadeManifest(root);
	const targetAsset = manifest.targets[target];
	if (!targetAsset) {
		throw new Error(`Unsupported Facade target "${target}". Supported: ${Object.keys(manifest.targets).join(', ')}`);
	}

	const toolsRoot = path.join(root, 'tools', 'facade');
	const cacheDir = path.join(toolsRoot, 'cache');
	const extOutRoot = path.join(toolsRoot, 'extensions');

	const mainVsix = await ensureVerifiedVsix({ manifest, asset: targetAsset, cacheDir, log });
	const windowVsix = await ensureVerifiedVsix({ manifest, asset: manifest.window, cacheDir, log });

	const mainDir = extractVsixExtension(mainVsix, path.join(extOutRoot, 'facade.facadecode'), { targetPlatform: target });
	const windowDir = extractVsixExtension(windowVsix, path.join(extOutRoot, 'facade.facadecode-window'));
	log(`[ OK ] Extracted Facade extensions into ${extOutRoot}`);

	if (linkDev && isDir(path.join(root, 'vscode', 'extensions'))) {
		ensureGitExclude(root, ['extensions/facade.facadecode/', 'extensions/facade.facadecode-window/']);
		for (const [name, src] of [['facade.facadecode', mainDir], ['facade.facadecode-window', windowDir]]) {
			const dst = path.join(root, 'vscode', 'extensions', name);
			fs.rmSync(dst, { recursive: true, force: true });
			fs.cpSync(src, dst, { recursive: true });
		}
		log('[ OK ] Synced dev extensions into vscode/extensions/ (excluded from vscode submodule git status)');
	}

	const configResult = ensureFacadeConfig({ facadeHome, mobiusRoot: root });
	const binDir = path.join(mainDir, 'bin');
	const names = executableNames(target.split('-')[0]);
	const compat = checkPlatformCompatibility({ binDir });
	for (const warning of compat.warnings) {
		log(`[WARN] ${warning}`);
	}

	log(`[ OK ] Facade home configured: ${configResult.configPath} (yolo=${configResult.yolo})`);
	log(`[ OK ] Binaries ready: ${path.join(binDir, names.facade)} & ${path.join(binDir, names.facadeMcp)}`);
	return {
		target,
		extensionVersion: manifest.extensionVersion,
		frameworkVersion: manifest.frameworkVersion,
		mainDir,
		windowDir,
		binDir,
		facadeBin: path.join(binDir, names.facade),
		facadeMcpBin: path.join(binDir, names.facadeMcp),
		configResult,
		compat,
	};
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const args = process.argv.slice(2);
	const targetIdx = args.indexOf('--target');
	const target = targetIdx >= 0 && args[targetIdx + 1] ? args[targetIdx + 1] : normalizeTarget();
	const linkDev = !args.includes('--no-link-dev');
	setupFacade({ target, linkDev }).catch(err => {
		console.error(`[FAIL] Facade setup failed: ${err.message}`);
		process.exit(1);
	});
}
