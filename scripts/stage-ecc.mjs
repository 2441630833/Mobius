// Cross-platform ECC (Everything Claude Code) payload staging for packaged Mobius builds.
//
// Layout in packaged client root:
//   <target>/scripts/ecc-agent-preflight.js
//   <target>/scripts/ecc-cli.js
//   <target>/<resources|Resources>/mobius-ecc/
//       package.json, skills/, agents/, manifests/, rules/, scripts/, node_modules/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destination = process.argv[2];
if (!destination) {
	throw new Error('Usage: node scripts/stage-ecc.mjs <client-root>');
}
if (process.env.SKIP_ECC_STAGE === '1') {
	console.log('[SKIP] SKIP_ECC_STAGE=1');
	process.exit(0);
}

const target = path.resolve(destination);
if (target === root) {
	throw new Error('Staging destination must differ from the source repository');
}
if (!fs.existsSync(target)) {
	throw new Error(`Client build output not found: ${target}`);
}

const sourceEcc = path.join(root, 'ECC');
if (!fs.existsSync(path.join(sourceEcc, 'package.json'))) {
	try {
		console.log('ECC submodule missing, attempting git submodule update --init ECC...');
		execSync('git submodule update --init ECC', { cwd: root, stdio: 'inherit' });
	} catch {
		// Fall through to explicit check below.
	}
}
if (!fs.existsSync(path.join(sourceEcc, 'package.json'))) {
	throw new Error('Initialize ECC submodule before packaging');
}

if (!fs.existsSync(path.join(sourceEcc, 'node_modules', 'js-yaml'))) {
	console.log('Installing production dependencies for ECC submodule...');
	execSync('npm install --omit=dev --no-audit --no-fund', { cwd: sourceEcc, stdio: 'inherit' });
}

const resourcesDirName = fs.existsSync(path.join(target, 'Resources')) && !fs.existsSync(path.join(target, 'resources'))
	? 'Resources'
	: 'resources';
const payload = path.join(target, resourcesDirName, 'mobius-ecc');
const clientScripts = path.join(target, 'scripts');

fs.mkdirSync(clientScripts, { recursive: true });
const scriptFiles = ['ecc-agent-preflight.js', 'ecc-cli.js'];
for (const name of scriptFiles) {
	const src = path.join(root, 'scripts', name);
	if (fs.existsSync(src)) {
		fs.copyFileSync(src, path.join(clientScripts, name));
	}
}

fs.rmSync(payload, { recursive: true, force: true });
fs.mkdirSync(payload, { recursive: true });

const excludedTopDirs = new Set(['.git', 'tests', 'docker']);
fs.cpSync(sourceEcc, payload, {
	recursive: true,
	filter: (src) => {
		const rel = path.relative(sourceEcc, src);
		if (!rel) {
			return true;
		}
		const firstSeg = rel.split(path.sep)[0];
		return !excludedTopDirs.has(firstSeg);
	},
});

const payloadScripts = path.join(payload, 'scripts');
fs.mkdirSync(payloadScripts, { recursive: true });
for (const name of scriptFiles) {
	const src = path.join(root, 'scripts', name);
	if (fs.existsSync(src)) {
		fs.copyFileSync(src, path.join(payloadScripts, name));
	}
}

const required = [
	path.join(clientScripts, 'ecc-agent-preflight.js'),
	path.join(clientScripts, 'ecc-cli.js'),
	path.join(payload, 'package.json'),
	path.join(payload, 'manifests', 'install-components.json'),
	path.join(payload, 'scripts', 'ecc.js'),
];
for (const reqPath of required) {
	if (!fs.existsSync(reqPath)) {
		throw new Error(`Staged ECC payload validation failed: ${reqPath}`);
	}
}

function countSkillMd(dir) {
	if (!fs.existsSync(dir)) {
		return 0;
	}
	let count = 0;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			count += countSkillMd(full);
		} else if (entry.name === 'SKILL.md') {
			count++;
		}
	}
	return count;
}

const skillCount = countSkillMd(path.join(payload, 'skills'));
console.log(`[ OK ] ECC payload staged (${skillCount} skills under ${resourcesDirName}/mobius-ecc)`);
