#!/usr/bin/env node
/**
 * Mobius — ECC Agent Preflight Runner
 *
 * Runs before every request in Mobius Agent mode:
 * 1. Analyzes workspace project structure and language/framework signals using ECC.
 * 2. Matches user prompt against ECC's 300+ skills and component catalog.
 * 3. Prepares optimized context (active instincts, quality gates, recommended skills).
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
	[/测试|单测|单元测试|集成测试|联调|回归|验收|验证|可用|跑通|试运行|全功能|所有功能/, 'test testing verification e2e qa'],
	[/修复|修\s*bug|调试|排查|诊断|故障|报错|错误|失败|崩溃|异常/, 'debug fix error troubleshooting'],
	[/更新|升级|安装|部署|发布|构建|打包|容器|镜像|脚本/, 'deployment build devops'],
	[/前端|页面|界面|组件|样式|布局|视觉|交互|设计|网页/, 'frontend ui design layout react'],
	[/后端|接口|服务端|微服务|路由|鉴权|权限/, 'backend api routing auth'],
	[/数据库|迁移|索引|慢查询|表结构/, 'database sql migration postgres'],
	[/安全|审计|漏洞|扫描|加密|防护/, 'security audit review scan'],
	[/重构|清理|优化|性能|加速|延迟|卡顿/, 'refactor cleanup performance'],
	[/审查|评审|检视/, 'code review'],
	[/架构|方案|规划|计划|设计稿/, 'architecture plan design'],
	[/文档|说明|注释|手册|指南/, 'documentation docs'],
	[/记忆|上下文|技能|自动路由/, 'memory context skill routing'],
	[/人工智能|大模型|智能体|工作流/, 'agent workflow harness'],
];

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
	} catch (err) {
		// Non-fatal fallback
		projectType = { languages: [], frameworks: [], primary: 'unknown', projectDir: cwd };
	}

	let consultResult = null;
	const matchedSkills = [];
	const matchedAgents = [];

	const consultQuery = prompt ? expandQueryForConsult(prompt, projectType) : '';
	if (consultQuery && /[a-z0-9]/i.test(consultQuery)) {
		try {
			const { buildConsultation } = require(path.join(eccRoot, 'scripts', 'consult.js'));
			consultResult = buildConsultation({
				query: consultQuery,
				target: 'antigravity',
				limit: 15,
			});

			const skillMatches = [];
			const capabilityMatches = [];
			for (const match of consultResult.matches || []) {
				if (match.family === 'skill') {
					skillMatches.push(match.componentId.replace(/^skill:/, ''));
				} else if (match.family === 'capability') {
					capabilityMatches.push(match.componentId.replace(/^capability:/, ''));
				} else if (match.family === 'agent') {
					matchedAgents.push(match.componentId.replace(/^agent:/, ''));
				}
			}
			for (const name of [...skillMatches, ...capabilityMatches]) {
				if (matchedSkills.length >= 5) {
					break;
				}
				if (!matchedSkills.includes(name)) {
					matchedSkills.push(name);
				}
			}
			if (matchedAgents.length > 3) {
				matchedAgents.length = 3;
			}
		} catch (err) {
			// Non-fatal fallback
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
		'- ECC Tools: You have access to ecc_run, ecc_consult, and ecc_skill for specialized auditing, workflows, and rules.',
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
};
