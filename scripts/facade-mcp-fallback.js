#!/usr/bin/env node
/**
 * Mobius — Facade Code MCP diagnostic fallback server.
 *
 * Started by scripts/facade-mcp-launcher.js only when Facade Framework binaries
 * (facade / facade-mcp) are not yet installed. Instead of failing silently and
 * hiding multi-agent tooling from the IDE, it exposes the exact eight Facade MCP
 * tool names and returns an actionable diagnosis (`npm run facade:setup`).
 *
 * Zero dependencies: newline-delimited JSON-RPC 2.0 stdio MCP transport.
 */
'use strict';

const readline = require('node:readline');

const SERVER_NAME = 'facade (mobius-fallback)';
const SERVER_VERSION = '0.1.7';
const SUPPORTED_PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const REASON = process.env.FACADE_MCP_FALLBACK_REASON || 'Facade Framework binaries are not installed yet';
const FACADE_HOME = process.env.FACADE_HOME || '';

const TOOLS = [
	{
		name: 'start_agent',
		description: 'Start a managed AI coding CLI agent in Facade (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				cli: { type: 'string', description: 'CLI ID (e.g. mobius, mobius-reviewer, claude, codex).' },
				folder: { type: 'string', description: 'Working folder for the agent.' },
				name: { type: 'string', description: 'Optional agent name.' },
				prompt: { type: 'string', description: 'Optional initial prompt.' },
				worktree: { type: 'boolean', description: 'Whether to start in a Git worktree.' },
				machine: { type: 'string', description: 'Optional remote machine selector.' },
			},
			required: ['cli'],
		},
	},
	{
		name: 'list_agents',
		description: 'List active Facade agents and machines (setup required: run `npm run facade:setup`).',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'stop_agent',
		description: 'Stop a running Facade agent (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: { agent: { type: 'string', description: 'Agent ID, name, or address.' } },
			required: ['agent'],
		},
	},
	{
		name: 'send_message',
		description: 'Send a message to a Facade agent (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				to: { type: 'string', description: 'Recipient agent address or name.' },
				text: { type: 'string', description: 'Message text.' },
				reply_to: { type: 'string', description: 'Optional message ID being answered.' },
			},
			required: ['to', 'text'],
		},
	},
	{
		name: 'read_messages',
		description: 'Read pending messages in this Guest inbox (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				after: { type: 'string' },
				last: { type: 'integer' },
				reply_to: { type: 'string' },
				timeout_seconds: { type: 'integer' },
			},
		},
	},
	{
		name: 'read_screen',
		description: 'Read terminal screen output of a Facade agent (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				lines: { type: 'integer' },
			},
			required: ['agent'],
		},
	},
	{
		name: 'type_text',
		description: 'Type text into a Facade agent terminal (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				text: { type: 'string' },
				enter: { type: 'boolean' },
			},
			required: ['agent', 'text'],
		},
	},
	{
		name: 'press_keys',
		description: 'Send keystrokes to a Facade agent terminal (setup required: run `npm run facade:setup`).',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				keys: { type: 'array', items: { type: 'string' } },
			},
			required: ['agent', 'keys'],
		},
	},
];

function send(message) {
	process.stdout.write(JSON.stringify(message) + '\n');
}

function handleRequest(msg) {
	if (!msg || typeof msg !== 'object') {
		return;
	}
	const { id, method, params } = msg;
	if (method === 'notifications/initialized' || id === undefined) {
		return;
	}
	if (method === 'initialize') {
		const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
		const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2025-11-25';
		send({
			jsonrpc: '2.0',
			id,
			result: {
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
				instructions: `Facade Framework is currently unavailable (${REASON}). Inform the user to run \`npm run facade:setup\` to install the pinned Facade binaries and extensions.`,
			},
		});
		return;
	}
	if (method === 'ping') {
		send({ jsonrpc: '2.0', id, result: {} });
		return;
	}
	if (method === 'tools/list') {
		send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
		return;
	}
	if (method === 'tools/call') {
		const toolName = params && typeof params.name === 'string' ? params.name : '';
		const known = TOOLS.some(t => t.name === toolName);
		const payload = known
			? {
				status: 'failure',
				reason: 'unavailable',
				message: `Facade Framework is not ready: ${REASON}. Run \`npm run facade:setup\` in the Mobius repository (or reinstall Mobius) to install Facade binaries.`,
				data: {
					facade_home: FACADE_HOME || null,
					fix_command: 'npm run facade:setup',
				},
			}
			: {
				status: 'failure',
				reason: 'unsupported',
				message: `Unknown Facade tool "${toolName}".`,
			};
		send({
			jsonrpc: '2.0',
			id,
			result: {
				isError: true,
				content: [{ type: 'text', text: JSON.stringify(payload) }],
				structuredContent: payload,
			},
		});
		return;
	}
	send({
		jsonrpc: '2.0',
		id,
		error: { code: -32601, message: `Method not found: ${method}` },
	});
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
	const trimmed = line.trim();
	if (!trimmed) {
		return;
	}
	try {
		handleRequest(JSON.parse(trimmed));
	} catch (err) {
		send({
			jsonrpc: '2.0',
			id: null,
			error: { code: -32700, message: `Parse error: ${err.message}` },
		});
	}
});
