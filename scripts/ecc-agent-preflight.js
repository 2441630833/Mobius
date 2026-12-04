#!/usr/bin/env node
/**
 * Mobius — ECC Agent Preflight Runner
 *
 * Runs before every request in Mobius Agent mode:
 * 1. Analyzes workspace project structure and language/framework signals using ECC.
 * 2. Matches user prompt against ECC's full 300+ skills and 70+ agent profiles
 *    (combining consult.js manifest matching with full frontmatter indexing and
 *    strict language/domain gating so irrelevant specialists never leak).
 * 3. Prepares optimized context (active instincts, quality gates, recommended skills & agents).
 * 4. Outputs structured JSON for integration into ContinueChatAgent.
 */

'use strict';

const path = require('node:path');
const fs = require('node:fs');

function resolveEccRoot(startDir) {
	const candidates = [];
	if (process.env.MOBIUS_ECC_ROOT) {
		candidates.push(process.env.MOBIUS_ECC_ROOT);
	}
	if (startDir) {
		candidates.push(path.join(startDir, 'resources', 'mobius-ecc'));
		candidates.push(path.join(startDir, 'ECC'));
	}
	// Packaged app: scripts/ -> sibling resources/mobius-ecc (or Resources/mobius-ecc on macOS)
	candidates.push(path.join(__dirname, '..', 'resources', 'mobius-ecc'));
	candidates.push(path.join(__dirname, '..', 'Resources', 'mobius-ecc'));
	// Packaged app: inside resources/mobius-ecc/scripts -> parent resources/mobius-ecc
	candidates.push(path.join(__dirname, '..'));
	// Monorepo checkout: scripts/ -> sibling ECC
	candidates.push(path.join(__dirname, '..', 'ECC'));
	// Current working directory
	candidates.push(path.join(process.cwd(), 'resources', 'mobius-ecc'));
	candidates.push(path.join(process.cwd(), 'ECC'));
	if (process.env.LOCALAPPDATA) {
		candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Mobius', 'resources', 'mobius-ecc'));
	}
	for (const candidate of candidates) {
		try {
			if (candidate && fs.existsSync(candidate) && fs.existsSync(path.join(candidate, 'package.json')) && (fs.existsSync(path.join(candidate, 'scripts', 'ecc.js')) || fs.existsSync(path.join(candidate, 'manifests', 'install-components.json')))) {
				return path.resolve(candidate);
			}
		} catch {
			// continue search
		}
	}
	return undefined;
}

const CJK_CONSULT_GLOSSARY = [
	[/测试|单测|单元测试|集成测试|端到端|联调|回归|验收|验证|可用|无误|跑通|试运行|全功能|所有功能/, 'test testing tdd verification e2e qa'],
	[/修复|修\s*bug|调试|排查|诊断|故障|报错|错误|失败|崩溃|异常|定位/, 'debug fix error troubleshooting'],
	[/编译|构建|类型错误|构建失败|编译报错/, 'build compile error resolver typescript'],
	[/更新|升级|安装|部署|发布|构建|打包|容器|镜像|脚本|流水线/, 'deployment build devops docker ci'],
	[/前端|页面|界面|组件|样式|布局|视觉|交互|设计|网页/, 'frontend ui design layout react'],
	[/无障碍|可访问性|读屏/, 'accessibility a11y aria'],
	[/后端|接口|服务端|微服务|路由|鉴权|权限/, 'backend api routing auth'],
	[/数据库|迁移|索引|慢查询|表结构/, 'database sql migration postgres'],
	[/安全|审计|漏洞|扫描|加密|防护/, 'security audit review scan'],
	[/重构|清理|冗余|简化|优化|性能|加速|延迟|卡顿|内存泄漏/, 'refactor cleanup performance optimization'],
	[/审查|评审|检视|走查|代码质量/, 'code review'],
	[/架构|方案|系统设计|规划|计划|路线图|设计稿/, 'architect architecture plan design'],
	[/文档|说明|注释|手册|指南/, 'documentation docs'],
	[/记忆|上下文|技能|自动路由|路由/, 'memory context skill routing'],
	[/人工智能|大模型|智能体|工作流|子代理/, 'agent workflow harness'],
	[/机器学习|深度学习|训练|推理|微调|评测|\brag\b/i, 'machine-learning ml pytorch rag eval'],
	[/网络|代理|超时|证书/, 'network troubleshoot proxy tls'],
];

const AGENT_REQUIRED_GATES = {
	'fsharp-reviewer': /\b(f#|fsharp|\.fsx?)\b/i,
	'csharp-reviewer': /\b(c#|csharp|dotnet|\.cs\b|aspnet)\b/i,
	'ruby-reviewer': /\b(ruby|rails|rspec|\.rb\b)\b/i,
	'php-reviewer': /\b(php|laravel|symfony|\.php\b)\b/i,
	'swift-reviewer': /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i,
	'swift-build-resolver': /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i,
	'kotlin-reviewer': /\b(kotlin|android|\.kt\b)\b/i,
	'kotlin-build-resolver': /\b(kotlin|android|\.kt\b)\b/i,
	'java-reviewer': /\b(java|spring|maven|gradle|\.java\b)\b/i,
	'java-build-resolver': /\b(java|spring|maven|gradle|\.java\b)\b/i,
	'cpp-reviewer': /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp)\b)\b/i,
	'cpp-build-resolver': /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp)\b)\b/i,
	'go-reviewer': /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|module|test)\b/i,
	'go-build-resolver': /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|build|test)\b/i,
	'rust-reviewer': /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i,
	'rust-build-resolver': /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i,
	'python-reviewer': /\b(python|pytest|pip|pyproject|\.py\b)\b/i,
	'django-reviewer': /\bdjango\b/i,
	'django-build-resolver': /\bdjango\b/i,
	'fastapi-reviewer': /\b(fastapi|uvicorn|pydantic)\b/i,
	'pytorch-build-resolver': /\b(pytorch|torch|cuda)\b/i,
	'dart-build-resolver': /\b(dart|flutter|pubspec|\.dart\b)\b/i,
	'flutter-reviewer': /\b(dart|flutter|pubspec|\.dart\b)\b/i,
	'harmonyos-app-resolver': /\b(harmonyos|arkts|ohos)\b|鸿蒙/i,
	'vue-reviewer': /\b(vue|nuxt|pinia|\.vue\b)\b/i,
	'react-reviewer': /\b(react|next\.?js|jsx|tsx)\b/i,
	'react-build-resolver': /\b(react|next\.?js|jsx|tsx)\b/i,
	'typescript-reviewer': /\b(typescript|tsconfig|\.tsx?\b)\b/i,
	'bengali-reviewer': /\b(bengali|bangla)\b/i,
	'healthcare-reviewer': /\b(hipaa|fhir|hl7|healthcare|clinical)\b|医疗/i,
	'homelab-architect': /\b(homelab|proxmox|unraid|truenas)\b/i,
	'seo-specialist': /\b(seo|sitemap|meta\s+tags)\b/i,
	'marketing-agent': /\b(marketing|campaign|copywriting|go-to-market)\b|营销/i,
	'opensource-forker': /\b(open.?source|fork\s+repo)\b/i,
	'opensource-packager': /\b(open.?source\s+packag)\b/i,
	'opensource-sanitizer': /\b(sanitize\s+repo|secret\s+scrub)\b/i,
	'gan-evaluator': /\b(gan|adversarial\s+eval)\b/i,
	'gan-generator': /\b(gan|adversarial\s+gen)\b/i,
	'gan-planner': /\b(gan|adversarial\s+plan)\b/i,
};

const STOP_WORDS = new Set([
	'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
	'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please', 'that', 'the',
	'this', 'to', 'use', 'want', 'we', 'with', 'you', 'your', 'all', 'can', 'help',
	'need', 'make', 'file', 'code', 'project', 'app', 'when', 'used', 'using',
]);

function expandQueryForConsult(prompt, projectType) {
	const extras = [];
	for (const [pattern, keywords] of CJK_CONSULT_GLOSSARY) {
		if (pattern.test(prompt)) {
			extras.push(keywords);
		}
	}
	let expanded = extras.length > 0 ? `${prompt} ${extras.join(' ')}` : prompt;
	// ECC consult.js throws when query contains no ASCII [a-z0-9] tokens;
	// fall back to detected project primary language if a CJK prompt matched no glossary rule.
	if (!/[a-z0-9]{2,}/i.test(expanded)) {
		const primary = projectType && projectType.primary && projectType.primary !== 'unknown'
			? projectType.primary
			: '';
		if (primary) {
			expanded = `${expanded} ${primary}`.trim();
		}
	}
	return expanded.trim();
}

function parseFrontmatterHead(filePath) {
	try {
		const fd = fs.openSync(filePath, 'r');
		try {
			const buf = Buffer.alloc(1024);
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
			const head = buf.toString('utf8', 0, bytesRead);
			if (!head.startsWith('---')) {
				return { name: '', description: '' };
			}
			const end = head.indexOf('\n---', 3);
			const yaml = end > 0 ? head.slice(3, end) : head.slice(3);
			const nameMatch = yaml.match(/^\s*name:\s*["']?([^"'\r\n]+)["']?/m);
			const descMatch = yaml.match(/^\s*description:\s*["']?([^"'\r\n]+)["']?/m);
			return {
				name: nameMatch ? nameMatch[1].trim() : '',
				description: descMatch ? descMatch[1].trim() : '',
			};
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return { name: '', description: '' };
	}
}

const catalogCache = new Map();

function loadEccDiskCatalog(eccRoot) {
	if (catalogCache.has(eccRoot)) {
		return catalogCache.get(eccRoot);
	}
	const skills = [];
	const agents = [];

	const skillsDir = path.join(eccRoot, 'skills');
	try {
		for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) {
				continue;
			}
			const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
			if (!fs.existsSync(skillMd)) {
				continue;
			}
			const meta = parseFrontmatterHead(skillMd);
			skills.push({
				name: entry.name,
				description: meta.description || '',
			});
		}
	} catch {
		// ignore missing skills dir
	}

	const agentsDir = path.join(eccRoot, 'agents');
	try {
		for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
			if (entry.isDirectory() || !entry.name.endsWith('.md')) {
				continue;
			}
			const filePath = path.join(agentsDir, entry.name);
			const meta = parseFrontmatterHead(filePath);
			const name = entry.name.replace(/\.md$/, '');
			agents.push({
				name,
				description: meta.description || '',
			});
		}
	} catch {
		// ignore missing agents dir
	}

	const catalog = { skills, agents };
	catalogCache.set(eccRoot, catalog);
	return catalog;
}

function tokenizeAscii(text) {
	const tokens = new Set();
	for (const match of String(text || '').toLowerCase().matchAll(/[a-z0-9][a-z0-9+#-]{1,}/g)) {
		const t = match[0];
		if (!STOP_WORDS.has(t)) {
			tokens.add(t);
		}
		if (t.includes('-')) {
			for (const part of t.split('-')) {
				if (part.length >= 2 && !STOP_WORDS.has(part)) {
					tokens.add(part);
				}
			}
		}
	}
	return tokens;
}

const SKILL_PREFIX_GATES = [
	[/^(?:flutter|dart)-/, /\b(flutter|dart|pubspec|\.dart\b)\b/i],
	[/^(?:csharp|dotnet)-/, /\b(c#|csharp|dotnet|\.cs\b|aspnet)\b/i],
	[/^(?:fsharp)-/, /\b(f#|fsharp|\.fsx?)\b/i],
	[/^(?:golang|go)-/, /\b(golang|go\.mod|\.go\b)\b|\bgo\s+(code|service|api|module|test)\b/i],
	[/^(?:rust)-/, /\b(rust|cargo|tokio|rustc|\.rs\b)\b/i],
	[/^(?:swift|ios)-/, /\b(swift|swiftui|xcode|ios|\.swift\b)\b/i],
	[/^(?:kotlin|android)-/, /\b(kotlin|android|\.kt\b)\b/i],
	[/^(?:java|springboot|spring|quarkus)-/, /\b(java|spring|springboot|quarkus|maven|gradle|\.java\b)\b/i],
	[/^(?:cpp|cmake)-/, /\b(c\+\+|cpp|cmake|clang|gcc|\.(cpp|cc|hpp)\b)\b/i],
	[/^(?:django)-/, /\bdjango\b/i],
	[/^(?:vue|nuxt)-/, /\b(vue|nuxt|pinia|\.vue\b)\b/i],
	[/^(?:angular)-/, /\bangular\b/i],
	[/^(?:ruby|rails)-/, /\b(ruby|rails|rspec|\.rb\b)\b/i],
	[/^(?:php|laravel)-/, /\b(php|laravel|symfony|\.php\b)\b/i],
	[/^(?:perl|elixir)-/, /\b(perl|elixir|phoenix)\b/i],
	[/^(?:bengali)-/, /\b(bengali|bangla)\b/i],
	[/^(?:windows-desktop)-/, /\b(windows|win32|wpf|winui|electron\.exe)\b|windows/i],
	[/^(?:scientific-db|bio|pubmed|healthcare|clinical)-/, /\b(pubmed|bioinformatics|genomic|clinical|healthcare|hipaa|scientific)\b|生物|医学|科研数据库/i],
	[/^(?:llm-trading|crypto|x402|defi|solana|solidity)-/, /\b(trading|crypto|x402|defi|solana|solidity|blockchain|web3)\b|交易|区块链/i],
];

function passesSkillGate(skillName, rawPrompt, stackText) {
	const lower = skillName.toLowerCase();
	for (const [prefixRe, signalRe] of SKILL_PREFIX_GATES) {
		if (prefixRe.test(lower)) {
			return signalRe.test(rawPrompt) || signalRe.test(stackText);
		}
	}
	return true;
}

function passesAgentGate(agentName, rawPrompt, stackText) {
	const gate = AGENT_REQUIRED_GATES[agentName.toLowerCase()];
	if (!gate) {
		return true;
	}
	return gate.test(rawPrompt) || gate.test(stackText);
}

function rankCatalogEntries(entries, expandedQuery, rawPrompt, stackText, boostNames, isAgent) {
	const queryTokens = tokenizeAscii(expandedQuery);
	const rawLower = rawPrompt.toLowerCase();
	const scored = [];
	for (const entry of entries) {
		const nameLower = entry.name.toLowerCase();
		if (isAgent && !rawLower.includes(nameLower) && !passesAgentGate(nameLower, rawPrompt, stackText)) {
			continue;
		}
		if (!isAgent && !rawLower.includes(nameLower) && !passesSkillGate(nameLower, rawPrompt, stackText)) {
			continue;
		}
		let score = 0;
		if (rawLower.includes(nameLower)) {
			score += 15;
		}
		const nameParts = nameLower.split(/[-_]+/).filter(Boolean);
		for (const part of nameParts) {
			if (part.length >= 3 && queryTokens.has(part)) {
				score += 4;
			}
		}
		const descTokens = tokenizeAscii(entry.description);
		let descHits = 0;
		for (const t of descTokens) {
			if (t.length >= 4 && queryTokens.has(t)) {
				descHits++;
				score += 1.2;
			}
		}
		if (descHits >= 3) {
			score += 2;
		}
		if (boostNames.has(nameLower) && (score > 0 || !isAgent)) {
			score += 5;
		}
		if (score >= 4) {
			scored.push({ name: entry.name, score });
		}
	}
	scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
	return scored.map(s => s.name);
}

function runPreflight(options = {}) {
	const prompt = (options.prompt || '').trim();
	const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
	const eccRoot = options.eccRoot ? path.resolve(options.eccRoot) : resolveEccRoot(cwd);

	if (!eccRoot) {
		return {
			ok: false,
			error: 'ECC submodule not found or uninitialized',
			summary: 'ECC: Not installed or submodule uninitialized',
			systemPrompt: '',
			matchedSkills: [],
			matchedAgents: [],
			projectType: null,
		};
	}

	let projectType = null;
	try {
		const { detectProjectType } = require(path.join(eccRoot, 'scripts', 'lib', 'project-detect.js'));
		projectType = detectProjectType(cwd);
	} catch {
		// Non-fatal fallback
		projectType = { languages: [], frameworks: [], primary: 'unknown', projectDir: cwd };
	}

	let consultResult = null;
	const consultSkillSet = new Set();
	const consultAgentSet = new Set();
	const matchedSkills = [];
	const matchedAgents = [];

	const stackText = [
		projectType?.primary,
		...(projectType?.languages || []),
		...(projectType?.frameworks || []),
	].filter(s => s && s !== 'unknown').join(' ');

	const consultQuery = prompt ? expandQueryForConsult(prompt, projectType) : '';
	if (consultQuery && /[a-z0-9]/i.test(consultQuery)) {
		try {
			const { buildConsultation } = require(path.join(eccRoot, 'scripts', 'consult.js'));
			consultResult = buildConsultation({
				query: consultQuery,
				target: 'antigravity',
				limit: 15,
			});

			for (const match of consultResult.matches || []) {
				if (match.family === 'skill') {
					consultSkillSet.add(match.componentId.replace(/^skill:/, '').toLowerCase());
				} else if (match.family === 'capability') {
					consultSkillSet.add(match.componentId.replace(/^capability:/, '').toLowerCase());
				} else if (match.family === 'agent') {
					const agentId = match.componentId.replace(/^agent:/, '').toLowerCase();
					if (passesAgentGate(agentId, prompt, stackText)) {
						consultAgentSet.add(agentId);
					}
				}
			}
		} catch {
			// Non-fatal fallback
		}

		// Index full ECC/skills (300+) and ECC/agents (70+) catalogs with strict gating
		const catalog = loadEccDiskCatalog(eccRoot);
		const diskSkills = rankCatalogEntries(catalog.skills, consultQuery, prompt, stackText, consultSkillSet, false);
		const diskAgents = rankCatalogEntries(catalog.agents, consultQuery, prompt, stackText, consultAgentSet, true);

		for (const s of [...diskSkills, ...consultSkillSet]) {
			if (matchedSkills.length >= 5) {
				break;
			}
			if (!passesSkillGate(s, prompt, stackText)) {
				continue;
			}
			// Prefer real ECC skill directory names over synthetic capability aliases when possible
			const hasDir = catalog.skills.some(entry => entry.name.toLowerCase() === s.toLowerCase());
			if (hasDir && !matchedSkills.includes(s)) {
				matchedSkills.push(s);
			}
		}
		if (!matchedSkills.length) {
			for (const s of consultSkillSet) {
				if (matchedSkills.length >= 5) {
					break;
				}
				if (!matchedSkills.includes(s)) {
					matchedSkills.push(s);
				}
			}
		}

		for (const a of [...diskAgents, ...consultAgentSet]) {
			if (matchedAgents.length >= 3) {
				break;
			}
			if (passesAgentGate(a, prompt, stackText) && !matchedAgents.includes(a)) {
				matchedAgents.push(a);
			}
		}
	}

	// Build summary line for chat progress
	const summaryParts = [];
	if (projectType && projectType.primary && projectType.primary !== 'unknown') {
		summaryParts.push(`Stack: ${projectType.primary}`);
	}
	if (matchedSkills.length > 0) {
		summaryParts.push(`Skills: ${matchedSkills.slice(0, 3).map(s => `\`${s}\``).join(', ')}`);
	}
	if (matchedAgents.length > 0) {
		summaryParts.push(`Agents: ${matchedAgents.slice(0, 2).map(a => `\`${a}\``).join(', ')}`);
	}
	const summary = summaryParts.length > 0
		? `ECC Preflight: Active (${summaryParts.join(' | ')})`
		: 'ECC Preflight: Active (General dev optimized)';

	// Build XML system prompt injection
	const promptLines = [
		'<ecc-context origin="submodules/ECC">',
		'<!-- Everything Claude Code (ECC) engineering harness active for this request -->',
		'<ecc-status readiness="active" />',
	];

	if (projectType) {
		promptLines.push(
			`<project-environment languages="${(projectType.languages || []).join(',')}" frameworks="${(projectType.frameworks || []).join(',')}" primary="${projectType.primary || ''}" root="${projectType.projectDir || cwd}" />`
		);
	}

	if (matchedSkills.length > 0 || matchedAgents.length > 0) {
		promptLines.push('<ecc-recommendations>');
		if (matchedSkills.length > 0) {
			promptLines.push(`  <recommended-skills>${matchedSkills.join(', ')}</recommended-skills>`);
		}
		if (matchedAgents.length > 0) {
			promptLines.push(`  <recommended-agents>${matchedAgents.join(', ')}</recommended-agents>`);
		}
		for (const match of (consultResult?.matches || []).slice(0, 3)) {
			promptLines.push(`  <match id="${match.componentId}" reason="${(match.reasons || []).join('; ')}">${match.description}</match>`);
		}
		promptLines.push('</ecc-recommendations>');
	}

	promptLines.push(
		'<ecc-engineering-principles>',
		'- Disciplined Engineering Loop: Plan -> Test/Audit -> Implement -> Verify -> Document.',
		'- Verification Gate: Never declare complete without verifying with get_errors / build / test.',
		'- Security & Safety: Validate inputs, inspect modified files, protect secrets.',
		'- ECC Tools: You have access to use_skill, use_agent, ecc_run, ecc_consult, and ecc_skill for specialized auditing, workflows, and rules.',
		'</ecc-engineering-principles>',
		'</ecc-context>'
	);

	const systemPrompt = promptLines.join('\n');

	return {
		ok: true,
		summary,
		systemPrompt,
		matchedSkills,
		matchedAgents,
		projectType,
	};
}

function parseArgs(args) {
	const options = { prompt: '', cwd: process.cwd(), json: false };
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--json') {
			options.json = true;
		} else if (arg === '--cwd' && i + 1 < args.length) {
			options.cwd = args[++i];
		} else if (!arg.startsWith('--')) {
			options.prompt = options.prompt ? `${options.prompt} ${arg}` : arg;
		}
	}
	return options;
}

function main() {
	const options = parseArgs(process.argv.slice(2));
	const result = runPreflight(options);

	if (options.json) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		console.log(result.summary);
		if (result.systemPrompt) {
			console.log('\n--- System Prompt ---\n' + result.systemPrompt);
		}
	}
}

if (require.main === module) {
	main();
}

module.exports = {
	resolveEccRoot,
	runPreflight,
	expandQueryForConsult,
	passesAgentGate,
};
