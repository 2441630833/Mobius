/**
 * Mobius — SHA-256 verified VSIX downloader and cross-platform extractor for Facade Code.
 * Zero external dependencies.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { executableNames, isDir, isFile } from './resolve.mjs';

export function sha256File(filePath) {
	const hash = crypto.createHash('sha256');
	const data = fs.readFileSync(filePath);
	hash.update(data);
	return hash.digest('hex');
}

function buildDownloadUrls(manifest, asset, env = process.env) {
	const urls = [];
	if (env.FACADE_VSIX_BASE_URL) {
		urls.push(`${env.FACADE_VSIX_BASE_URL.replace(/\/+$/, '')}/${asset.file}`);
	}
	const githubUrl = `${manifest.releaseBaseUrl.replace(/\/+$/, '')}/${asset.file}`;
	if (env.GH_PROXY) {
		urls.push(`${env.GH_PROXY.replace(/\/+$/, '')}/${githubUrl}`);
	}
	urls.push(githubUrl);
	if (!env.GH_PROXY && env.FACADE_DISABLE_GH_PROXY !== '1') {
		urls.push(`https://gh-proxy.com/${githubUrl}`);
		urls.push(`https://gh-proxy.org/${githubUrl}`);
	}
	if (manifest.openVsxBaseUrl && asset.openVsxPath) {
		urls.push(`${manifest.openVsxBaseUrl.replace(/\/+$/, '')}/${asset.openVsxPath}`);
	}
	return urls;
}

function findCurlExecutable() {
	if (process.platform === 'win32') {
		const sysCurl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
		return isFile(sysCurl) ? sysCurl : 'curl.exe';
	}
	return 'curl';
}

async function downloadFile(url, destPath) {
	fs.mkdirSync(path.dirname(destPath), { recursive: true });
	const tmp = `${destPath}.${process.pid}.part`;
	fs.rmSync(tmp, { force: true });

	try {
		// Mirror Mobius scripts/install-win.ps1: use curl with stall detection
		// (--speed-limit / --speed-time) so throttled hosts fail over in ~15s instead of hanging.
		const curlBin = findCurlExecutable();
		let usedCurl = false;
		try {
			execFileSync(
				curlBin,
				[
					'-fsSL',
					'--connect-timeout', '15',
					'--speed-limit', '32768',
					'--speed-time', '15',
					'--max-time', '180',
					'-A', 'Mobius-Facade-Setup/1.0',
					'-o', tmp,
					url,
				],
				{ stdio: 'pipe', timeout: 190000, windowsHide: true },
			);
			usedCurl = true;
		} catch (curlErr) {
			if (curlErr && curlErr.code !== 'ENOENT') {
				throw curlErr;
			}
		}

		if (usedCurl) {
			fs.renameSync(tmp, destPath);
			return;
		}

		if (process.platform === 'win32') {
			execFileSync(
				'powershell.exe',
				[
					'-NoProfile',
					'-NonInteractive',
					'-Command',
					'[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; ' +
					'Invoke-WebRequest -Uri $env:MOBIUS_DL_URL -OutFile $env:MOBIUS_DL_OUT -UseBasicParsing -TimeoutSec 90 -Headers @{"User-Agent"="Mobius-Facade-Setup/1.0"}',
				],
				{
					stdio: 'pipe',
					timeout: 100000,
					windowsHide: true,
					env: { ...process.env, MOBIUS_DL_URL: url, MOBIUS_DL_OUT: tmp },
				},
			);
			fs.renameSync(tmp, destPath);
			return;
		}

		const res = await fetch(url, {
			headers: { 'User-Agent': 'Mobius-Facade-Setup/1.0' },
			redirect: 'follow',
			signal: AbortSignal.timeout(90000),
		});
		if (!res.ok) {
			throw new Error(`HTTP ${res.status} ${res.statusText}`);
		}
		const buf = Buffer.from(await res.arrayBuffer());
		fs.writeFileSync(tmp, buf);
		fs.renameSync(tmp, destPath);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/**
 * Ensures a pinned VSIX exists in cacheDir and matches its expected SHA-256.
 * Checks FACADE_VSIX_DIR first for air-gapped or pre-downloaded builds.
 */
export async function ensureVerifiedVsix({
	manifest,
	asset,
	cacheDir,
	env = process.env,
	log = console.log,
}) {
	fs.mkdirSync(cacheDir, { recursive: true });
	const cachedPath = path.join(cacheDir, asset.file);

	if (isFile(cachedPath)) {
		const actual = sha256File(cachedPath);
		if (actual === asset.sha256) {
			log(`[ OK ] Cached & verified ${asset.file}`);
			return cachedPath;
		}
		log(`[WARN] Cached ${asset.file} hash mismatch (${actual.slice(0, 12)} != ${asset.sha256.slice(0, 12)}), re-fetching...`);
		fs.rmSync(cachedPath, { force: true });
	}

	if (env.FACADE_VSIX_DIR) {
		const localFile = path.join(path.resolve(env.FACADE_VSIX_DIR), asset.file);
		if (isFile(localFile)) {
			const actual = sha256File(localFile);
			if (actual !== asset.sha256) {
				throw new Error(`SHA-256 mismatch for local ${localFile}: expected ${asset.sha256}, got ${actual}`);
			}
			fs.copyFileSync(localFile, cachedPath);
			log(`[ OK ] Copied & verified local ${asset.file}`);
			return cachedPath;
		}
	}

	const urls = buildDownloadUrls(manifest, asset, env);
	const errors = [];
	for (const url of urls) {
		try {
			log(`[GET ] Downloading ${asset.file} from ${url}`);
			await downloadFile(url, cachedPath);
			const actual = sha256File(cachedPath);
			if (actual !== asset.sha256) {
				fs.rmSync(cachedPath, { force: true });
				throw new Error(`SHA-256 mismatch (expected ${asset.sha256}, got ${actual})`);
			}
			log(`[ OK ] Verified ${asset.file} (sha256:${actual.slice(0, 12)}...)`);
			return cachedPath;
		} catch (err) {
			errors.push(`${url} -> ${err.message}`);
			fs.rmSync(cachedPath, { force: true });
		}
	}

	throw new Error(
		`Failed to download verified ${asset.file}:\n  - ${errors.join('\n  - ')}\n` +
		`Hint: set FACADE_VSIX_DIR to a folder containing ${asset.file} or set GH_PROXY.`,
	);
}

function extractZipToDir(zipPath, outDir) {
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(outDir, { recursive: true });
	if (process.platform === 'win32') {
		const ps = [
			'-NoProfile',
			'-NonInteractive',
			'-Command',
			`Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:MOBIUS_ZIP_SRC, $env:MOBIUS_ZIP_DST)`,
		];
		execFileSync('powershell.exe', ps, {
			stdio: 'pipe',
			env: { ...process.env, MOBIUS_ZIP_SRC: zipPath, MOBIUS_ZIP_DST: outDir },
		});
		return;
	}
	try {
		execFileSync('unzip', ['-q', '-o', zipPath, '-d', outDir], { stdio: 'pipe' });
	} catch {
		execFileSync('python3', ['-m', 'zipfile', '-e', zipPath, outDir], { stdio: 'pipe' });
	}
}

/**
 * Extracts a VSIX's `extension/` payload into `destDir` and validates binaries.
 */
export function extractVsixExtension(vsixPath, destDir, { targetPlatform = null } = {}) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-facade-vsix-'));
	try {
		extractZipToDir(vsixPath, tmpDir);
		const extRoot = path.join(tmpDir, 'extension');
		if (!isDir(extRoot) || !isFile(path.join(extRoot, 'package.json'))) {
			throw new Error(`Invalid VSIX structure (missing extension/package.json): ${vsixPath}`);
		}
		fs.rmSync(destDir, { recursive: true, force: true });
		fs.mkdirSync(path.dirname(destDir), { recursive: true });
		fs.cpSync(extRoot, destDir, { recursive: true });

		if (targetPlatform) {
			const plat = targetPlatform.split('-')[0];
			const names = executableNames(plat);
			const binDir = path.join(destDir, 'bin');
			const facadeBin = path.join(binDir, names.facade);
			const mcpBin = path.join(binDir, names.facadeMcp);
			if (!isFile(facadeBin) || !isFile(mcpBin)) {
				throw new Error(`Extracted extension missing expected Facade binaries in ${binDir}`);
			}
			if (process.platform !== 'win32' && plat !== 'win32') {
				fs.chmodSync(facadeBin, 0o755);
				fs.chmodSync(mcpBin, 0o755);
			}
		}
		return destDir;
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}
