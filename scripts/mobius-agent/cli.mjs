#!/usr/bin/env node
/**
 * Mobius Agent CLI — interactive PTY REPL & one-shot coding agent for Facade Code.
 *
 * Automatically reuses Mobius's model settings (.env / ~/.continue/config.yaml),
 * workspace `.agents/skills/`, and ECC specialist profiles (`--role`).
 */
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findMobiusRoot, resolveFacadeBinaries, resolveFacadeHome } from '../facade/resolve.mjs';
import { redactModelConfig, resolveModelConfig } from './config.mjs';
import { buildSystemPrompt, runAgentTurn } from './engine.mjs';
import { FacadeMcpBridge } from './facade-bridge.mjs';
import { discoverCapabilities, loadRoleProfile, readCapabilityContent, searchCapabilities } from './skills.mjs';
import { createWorkspaceToolset } from './tools.mjs';

const VERSION = '1.0.0';

function parseCliArgs(argv) {
	const opts = {
		role: null,
		prompt: null,
		cwd: process.cwd(),
		model: null,
		baseUrl: null,
		apiKey: null,
		profile: null,
		maxSteps: 30,
		approve: false,
		facadeTools: process.env.MOBIUS_AGENT_FACADE_TOOLS === '1',
		doctor: false,
		version: false,
		help: false,
	};

	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--help' || arg === '-h') opts.help = true;
		else if (arg === '--version' || arg === '-v') opts.version = true;
		else if (arg === '--doctor') opts.doctor = true;
		else if (arg === '--approve') opts.approve = true;
		else if (arg === '--facade-tools') opts.facadeTools = true;
		else if ((arg === '--role' || arg === '-r') && argv[i + 1]) opts.role = argv[++i];
		else if ((arg === '--prompt' || arg === '-p') && argv[i + 1]) opts.prompt = argv[++i];
		else if (arg === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
		else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
		else if (arg === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
		else if (arg === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
		else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
		else if (arg === '--max-steps' && argv[i + 1]) opts.maxSteps = Math.max(1, Number.parseInt(argv[++i], 10) || 30);
		else if (!arg.startsWith('-')) positional.push(arg);
	}

	if (!opts.prompt && positional.length > 0) {
		opts.prompt = positional.join(' ');
	}
	return opts;
}

function printHelp() {
	console.log(`Mobius Agent CLI v${VERSION}

Usage:
  node scripts/mobius-agent/cli.mjs [options] [prompt]

Options:
  -r, --role <name>       Load an ECC specialist profile (e.g. planner, architect, code-reviewer, tdd-guide)
  -p, --prompt <text>     Run one-shot prompt and exit
      --cwd <dir>         Workspace directory (default: current directory)
      --model <id>        Override model name
      --base-url <url>    Override OpenAI-compatible base URL
      --api-key <key>     Override API key
      --profile <name>    Select a named .env profile or Continue model name
      --max-steps <n>     Max tool steps per turn (default: 30)
      --approve           Prompt before running shell commands
      --facade-tools      Connect to facade-mcp as Guest to orchestrate sibling agents
      --doctor            Print resolved config, capabilities, and Facade diagnostics as JSON
  -v, --version           Print version
  -h, --help              Show this help

Interactive REPL commands:
  /help  /status  /model  /role [name]  /roles  /skills [query]  /skill <name>  /facade [on|off|list]  /clear  /exit`);
}

function makePromptLabel(roleName) {
	return roleName ? `mobius[${roleName}]> ` : 'mobius> ';
}

async function runDoctor(opts, mobiusRoot) {
	const capabilities = discoverCapabilities({ cwd: opts.cwd, mobiusRoot });
	let model = null;
	let modelError = null;
	try {
		model = redactModelConfig(resolveModelConfig({
			cwd: opts.cwd,
			mobiusRoot,
			cliModel: opts.model,
			cliBaseUrl: opts.baseUrl,
			cliApiKey: opts.apiKey,
			envProfile: opts.profile,
		}));
	} catch (err) {
		modelError = err.message;
	}

	const roleProfile = opts.role ? loadRoleProfile(capabilities, opts.role) : null;
	const facadeHome = resolveFacadeHome();
	const facadeBins = resolveFacadeBinaries({ root: mobiusRoot, facadeHome });

	console.log(JSON.stringify({
		version: VERSION,
		cwd: opts.cwd,
		mobiusRoot,
		model,
		modelError,
		requestedRole: opts.role,
		roleLoaded: roleProfile ? { name: roleProfile.name, source: roleProfile.source } : null,
		skillsCount: capabilities.skills.size,
		eccProfilesCount: capabilities.profiles.size,
		eccRoot: capabilities.eccRoot,
		facade: {
			home: facadeHome,
			agentEnv: process.env.FACADE_AGENT || null,
			binaries: facadeBins,
		},
	}, null, 2));
}

async function main() {
	const opts = parseCliArgs(process.argv.slice(2));
	if (opts.help) {
		printHelp();
		return;
	}
	if (opts.version) {
		console.log(`mobius-agent ${VERSION}`);
		return;
	}

	const mobiusRoot = findMobiusRoot(opts.cwd);
	if (opts.doctor) {
		await runDoctor(opts, mobiusRoot);
		return;
	}

	const capabilities = discoverCapabilities({ cwd: opts.cwd, mobiusRoot });
	let roleProfile = null;
	if (opts.role) {
		roleProfile = loadRoleProfile(capabilities, opts.role);
		if (!roleProfile) {
			process.stderr.write(`[mobius-agent] Warning: ECC role "${opts.role}" not found; continuing in default mode.\n`);
		}
	}

	let modelConfig = null;
	let modelError = null;
	try {
		modelConfig = resolveModelConfig({
			cwd: opts.cwd,
			mobiusRoot,
			cliModel: opts.model,
			cliBaseUrl: opts.baseUrl,
			cliApiKey: opts.apiKey,
			envProfile: opts.profile,
		});
	} catch (err) {
		modelError = err.message;
	}

	let facadeBridge = null;
	let facadeTools = [];
	const connectFacade = async () => {
		if (facadeBridge) {
			return true;
		}
		const bridge = FacadeMcpBridge.resolve({ root: mobiusRoot });
		if (!bridge) {
			return false;
		}
		await bridge.connect();
		facadeBridge = bridge;
		facadeTools = bridge.asOpenAiTools();
		return true;
	};

	if (opts.facadeTools) {
		try {
			await connectFacade();
		} catch (err) {
			process.stderr.write(`[mobius-agent] Facade MCP bridge unavailable: ${err.message}\n`);
		}
	}

	const cleanup = () => {
		if (facadeBridge) {
			facadeBridge.close();
			facadeBridge = null;
		}
	};
	process.on('exit', cleanup);

	const makeMessages = () => [{
		role: 'system',
		content: buildSystemPrompt({
			cwd: opts.cwd,
			roleProfile,
			capabilities,
			facadeConnected: Boolean(facadeBridge),
		}),
	}];

	// One-shot mode
	if (opts.prompt) {
		if (!modelConfig) {
			process.stderr.write(`[mobius-agent] ${modelError}\n`);
			process.exit(1);
		}
		const toolset = createWorkspaceToolset({ cwd: opts.cwd, capabilities, extraTools: facadeTools });
		const messages = [...makeMessages(), { role: 'user', content: opts.prompt }];
		try {
			await runAgentTurn({
				modelConfig,
				messages,
				toolset,
				maxSteps: opts.maxSteps,
				onToolStart: ({ step, name }) => process.stderr.write(`[step ${step}] tool: ${name}\n`),
				onText: text => process.stdout.write(`${text}\n`),
			});
		} finally {
			cleanup();
		}
		return;
	}

	// Interactive PTY REPL mode
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
		terminal: Boolean(process.stdout.isTTY),
	});

	let activeController = null;
	let messages = makeMessages();

	const askApproval = async (command, args) => {
		const cmdLine = [command, ...args].join(' ');
		return new Promise(resolve => {
			rl.question(`[approve] Run "${cmdLine}"? [y/N] `, answer => {
				resolve(/^y(es)?$/i.test(String(answer || '').trim()));
			});
		});
	};

	const buildToolset = () => createWorkspaceToolset({
		cwd: opts.cwd,
		capabilities,
		approveCommand: opts.approve ? askApproval : null,
		extraTools: facadeTools,
	});

	console.log(`Mobius Agent v${VERSION}${roleProfile ? ` · role: ${roleProfile.name}` : ''}`);
	console.log(`Workspace : ${opts.cwd}`);
	console.log(`Model     : ${modelConfig ? `${modelConfig.model} (${modelConfig.baseUrl})` : `NOT CONFIGURED (${modelError})`}`);
	console.log(`Library   : ${capabilities.skills.size} skills · ${capabilities.profiles.size} ECC profiles${facadeBridge ? ` · Facade MCP (${facadeTools.length} tools)` : ''}`);
	console.log('Type a task or /help for commands.\n');

	rl.on('SIGINT', () => {
		if (activeController) {
			activeController.abort();
			console.log('\n[cancelled current turn]');
		} else {
			console.log('\nExiting Mobius Agent.');
			cleanup();
			rl.close();
			process.exit(0);
		}
	});

	const promptNext = () => {
		rl.setPrompt(makePromptLabel(roleProfile?.name));
		rl.prompt();
	};

	rl.on('line', async rawLine => {
		const line = rawLine.trim();
		if (!line) {
			promptNext();
			return;
		}

		if (line === '/exit' || line === '/quit') {
			cleanup();
			rl.close();
			return;
		}
		if (line === '/help') {
			console.log('Commands: /help, /status, /model, /role [name], /roles, /skills [query], /skill <name>, /facade [on|off|list], /clear, /exit');
			promptNext();
			return;
		}
		if (line === '/clear') {
			messages = makeMessages();
			console.log('Conversation cleared.');
			promptNext();
			return;
		}
		if (line === '/status' || line === '/model') {
			console.log(JSON.stringify({
				model: redactModelConfig(modelConfig),
				modelError,
				role: roleProfile?.name || null,
				turns: messages.length - 1,
				skills: capabilities.skills.size,
				eccProfiles: capabilities.profiles.size,
				facadeConnected: Boolean(facadeBridge),
			}, null, 2));
			promptNext();
			return;
		}
		if (line === '/roles') {
			const names = [...capabilities.profiles.keys()].sort();
			console.log(names.length ? names.join(', ') : 'No ECC profiles found.');
			promptNext();
			return;
		}
		if (line.startsWith('/role')) {
			const requested = line.slice(5).trim();
			if (!requested) {
				roleProfile = null;
				messages = makeMessages();
				console.log('Switched to default Mobius Agent role.');
			} else {
				const loaded = loadRoleProfile(capabilities, requested);
				if (!loaded) {
					console.log(`Role "${requested}" not found. Run /roles to see available ECC profiles.`);
				} else {
					roleProfile = loaded;
					messages = makeMessages();
					console.log(`Loaded ECC role "${loaded.name}" and reset session prompt.`);
				}
			}
			promptNext();
			return;
		}
		if (line.startsWith('/skills')) {
			const query = line.slice(7).trim();
			const matches = searchCapabilities(capabilities, query, { kind: 'skill', limit: 20 });
			for (const item of matches) {
				console.log(`  - ${item.name} [${item.source}]${item.description ? `: ${item.description}` : ''}`);
			}
			if (matches.length === 0) {
				console.log('No matching skills found.');
			}
			promptNext();
			return;
		}
		if (line.startsWith('/skill ')) {
			const skillName = line.slice(7).trim();
			const entry = capabilities.skills.get(skillName);
			if (!entry) {
				console.log(`Skill "${skillName}" not found.`);
			} else {
				const loaded = readCapabilityContent(entry);
				messages.push({ role: 'system', content: `Loaded Mobius Skill "${loaded.name}":\n\n${loaded.content}` });
				console.log(`Injected skill "${loaded.name}" into context.`);
			}
			promptNext();
			return;
		}
		if (line.startsWith('/facade')) {
			const sub = line.slice(7).trim() || 'list';
			try {
				if (sub === 'off') {
					cleanup();
					facadeTools = [];
					messages[0].content = buildSystemPrompt({ cwd: opts.cwd, roleProfile, capabilities, facadeConnected: false });
					console.log('Disconnected Facade MCP bridge.');
				} else if (sub === 'on') {
					const ok = await connectFacade();
					if (ok) {
						messages[0].content = buildSystemPrompt({ cwd: opts.cwd, roleProfile, capabilities, facadeConnected: true });
						console.log(`Connected Facade MCP bridge (${facadeTools.length} tools).`);
					} else {
						console.log('Facade binaries not found. Run `npm run facade:setup`.');
					}
				} else if (sub === 'list') {
					const ok = await connectFacade();
					if (!ok) {
						console.log('Facade binaries not found. Run `npm run facade:setup`.');
					} else {
						const res = await facadeBridge.callTool('list_agents', {});
						console.log(res);
					}
				}
			} catch (err) {
				console.log(`Facade error: ${err.message}`);
			}
			promptNext();
			return;
		}

		if (!modelConfig) {
			try {
				modelConfig = resolveModelConfig({
					cwd: opts.cwd,
					mobiusRoot,
					cliModel: opts.model,
					cliBaseUrl: opts.baseUrl,
					cliApiKey: opts.apiKey,
					envProfile: opts.profile,
				});
				modelError = null;
			} catch (err) {
				console.log(`[error] ${err.message}`);
				promptNext();
				return;
			}
		}

		messages.push({ role: 'user', content: line });
		activeController = new AbortController();
		try {
			await runAgentTurn({
				modelConfig,
				messages,
				toolset: buildToolset(),
				maxSteps: opts.maxSteps,
				signal: activeController.signal,
				onToolStart: ({ step, name, args }) => {
					const preview = JSON.stringify(args).slice(0, 100);
					console.log(`  [${step}] ${name}(${preview})`);
				},
				onText: text => {
					console.log(`\n${text}\n`);
				},
			});
		} catch (err) {
			console.log(`\n[error] ${err.message}\n`);
		} finally {
			activeController = null;
		}
		promptNext();
	});

	rl.on('close', () => {
		cleanup();
	});

	promptNext();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main().catch(err => {
		process.stderr.write(`[mobius-agent] fatal: ${err.message}\n`);
		process.exit(1);
	});
}
