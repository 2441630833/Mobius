#!/usr/bin/env node
/**
 * Mobius — Cross-platform Facade Code + mobius-agent payload staging for packaged builds.
 *
 * Usage:
 *   node scripts/stage-facade.mjs <client-root> [arch] [platform]
 *
 * Layout staged into <client-root>:
 *   <resources|Resources>/app/extensions/facade.facadecode/        (with target bin/facade + facade-mcp)
 *   <resources|Resources>/app/extensions/facade.facadecode-window/ (universal window companion)
 *   <resources|Resources>/LICENSE-FACADECODE.txt                   (MIT attribution)
 *   config/facade.version
 *   scripts/facade-mcp-launcher.js
 *   scripts/facade-mcp-fallback.js
 *   scripts/facade/{resolve,ensure-config,archive}.mjs
 *   scripts/mobius-agent/*.mjs (runtime files only)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureVerifiedVsix, extractVsixExtension } from './facade/archive.mjs';
import { executableNames, isDir, isFile, loadFacadeManifest, normalizeTarget } from './facade/resolve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function stageFacade({
	destination,
	arch = process.arch,
	platform = process.platform,
	log = console.log,
} = {}) {
	if (!destination) {
		throw new Error('Usage: node scripts/stage-facade.mjs <client-root> [arch] [platform]');
	}
	if (process.env.SKIP_FACADE_STAGE === '1') {
		log('[SKIP] SKIP_FACADE_STAGE=1');
		return { skipped: true };
	}

	const targetRoot = path.resolve(destination);
	if (targetRoot === root) {
		throw new Error('Staging destination must differ from the source repository');
	}
	if (!isDir(targetRoot)) {
		throw new Error(`Client build output not found: ${targetRoot}`);
	}

	const target = normalizeTarget(platform, arch);
	const manifest = loadFacadeManifest(root);
	const targetAsset = manifest.targets[target];
	if (!targetAsset) {
		throw new Error(`Unsupported Facade target "${target}". Supported: ${Object.keys(manifest.targets).join(', ')}`);
	}

	const cacheDir = path.join(root, 'tools', 'facade', 'cache');
	const mainVsix = await ensureVerifiedVsix({ manifest, asset: targetAsset, cacheDir, log });
	const windowVsix = await ensureVerifiedVsix({ manifest, asset: manifest.window, cacheDir, log });

	const resourcesDirName = isDir(path.join(targetRoot, 'Resources')) && !isDir(path.join(targetRoot, 'resources'))
		? 'Resources'
		: 'resources';
	const extensionsRoot = path.join(targetRoot, resourcesDirName, 'app', 'extensions');
	fs.mkdirSync(extensionsRoot, { recursive: true });

	const mainDest = extractVsixExtension(mainVsix, path.join(extensionsRoot, 'facade.facadecode'), { targetPlatform: target });
	const windowDest = extractVsixExtension(windowVsix, path.join(extensionsRoot, 'facade.facadecode-window'));

	// Preserve upstream MIT license in packaged resources.
	const upstreamLicense = path.join(mainDest, 'LICENSE.txt');
	if (isFile(upstreamLicense)) {
		fs.copyFileSync(upstreamLicense, path.join(targetRoot, resourcesDirName, 'LICENSE-FACADECODE.txt'));
	}

	// Stage version manifest.
	fs.mkdirSync(path.join(targetRoot, 'config'), { recursive: true });
	fs.copyFileSync(path.join(root, 'config', 'facade.version'), path.join(targetRoot, 'config', 'facade.version'));

	// Stage MCP launcher, fallback, shared facade helpers, and mobius-agent CLI.
	const scriptsDest = path.join(targetRoot, 'scripts');
	fs.mkdirSync(path.join(scriptsDest, 'facade'), { recursive: true });
	fs.mkdirSync(path.join(scriptsDest, 'mobius-agent'), { recursive: true });

	for (const file of ['facade-mcp-launcher.js', 'facade-mcp-fallback.js']) {
		fs.copyFileSync(path.join(root, 'scripts', file), path.join(scriptsDest, file));
	}
	for (const file of ['resolve.mjs', 'ensure-config.mjs', 'archive.mjs']) {
		fs.copyFileSync(path.join(root, 'scripts', 'facade', file), path.join(scriptsDest, 'facade', file));
	}
	for (const entry of fs.readdirSync(path.join(root, 'scripts', 'mobius-agent'), { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs')) {
			continue;
		}
		fs.copyFileSync(path.join(root, 'scripts', 'mobius-agent', entry.name), path.join(scriptsDest, 'mobius-agent', entry.name));
	}

	// Validate staged layout.
	const names = executableNames(target.split('-')[0]);
	const required = [
		path.join(mainDest, 'package.json'),
		path.join(mainDest, 'bin', names.facade),
		path.join(mainDest, 'bin', names.facadeMcp),
		path.join(windowDest, 'package.json'),
		path.join(scriptsDest, 'facade-mcp-launcher.js'),
		path.join(scriptsDest, 'facade-mcp-fallback.js'),
		path.join(scriptsDest, 'facade', 'resolve.mjs'),
		path.join(scriptsDest, 'facade', 'ensure-config.mjs'),
		path.join(scriptsDest, 'mobius-agent', 'cli.mjs'),
		path.join(targetRoot, 'config', 'facade.version'),
	];
	for (const req of required) {
		if (!isFile(req)) {
			throw new Error(`Staged Facade payload validation failed: missing ${req}`);
		}
	}

	log(`[ OK ] Facade Code ${manifest.extensionVersion} (${target}) + mobius-agent staged in ${targetRoot}`);
	return { target, mainDest, windowDest, resourcesDirName };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const [, , destination, arch, platform] = process.argv;
	stageFacade({ destination, arch, platform }).catch(err => {
		console.error(`[FAIL] ${err.message}`);
		process.exit(1);
	});
}
