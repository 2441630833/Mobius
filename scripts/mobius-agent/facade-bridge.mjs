/**
 * Mobius Agent — zero-dependency stdio MCP Guest client for Facade Framework.
 *
 * Allows a Mobius Agent session to collaborate with other Facade agents via the
 * 8 standard Facade MCP tools (`start_agent`, `list_agents`, `stop_agent`,
 * `send_message`, `read_messages`, `read_screen`, `type_text`, `press_keys`).
 */
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { resolveFacadeBinaries, resolveFacadeHome } from '../facade/resolve.mjs';

export class FacadeMcpBridge {
	constructor({ facadeBin, facadeMcpBin, facadeHome, env = process.env } = {}) {
		this.facadeBin = facadeBin;
		this.facadeMcpBin = facadeMcpBin;
		this.facadeHome = facadeHome;
		this.env = env;
		this.child = null;
		this.nextId = 1;
		this.pending = new Map();
		this.tools = [];
	}

	static resolve({ root, env = process.env } = {}) {
		const facadeHome = resolveFacadeHome(env);
		const bins = resolveFacadeBinaries({ root, facadeHome, env });
		if (!bins.facadeMcp) {
			return null;
		}
		return new FacadeMcpBridge({
			facadeBin: bins.facade,
			facadeMcpBin: bins.facadeMcp,
			facadeHome,
			env,
		});
	}

	async connect({ timeoutMs = 15000 } = {}) {
		if (this.child) {
			return this.tools;
		}
		const childEnv = { ...this.env, FACADE_HOME: this.facadeHome };
		// Strip enclosing agent identity so custom mobius-agent joins cleanly as a Guest.
		delete childEnv.FACADE_AGENT;

		if (this.facadeBin) {
			spawnSync(this.facadeBin, ['daemon', '--detach'], {
				env: childEnv,
				timeout: 12000,
				windowsHide: true,
				stdio: 'ignore',
			});
		}

		this.child = spawn(this.facadeMcpBin, [], {
			env: childEnv,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'pipe'],
		});

		const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
		rl.on('line', line => {
			const trimmed = line.trim();
			if (!trimmed) {
				return;
			}
			let msg;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (msg.id != null && this.pending.has(msg.id)) {
				const { resolve, reject, timer } = this.pending.get(msg.id);
				clearTimeout(timer);
				this.pending.delete(msg.id);
				if (msg.error) {
					reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				} else {
					resolve(msg.result);
				}
			}
		});

		this.child.on('exit', () => {
			for (const [, waiter] of this.pending) {
				clearTimeout(waiter.timer);
				waiter.reject(new Error('facade-mcp process exited'));
			}
			this.pending.clear();
			this.child = null;
		});

		await this.request('initialize', {
			protocolVersion: '2025-11-25',
			capabilities: {},
			clientInfo: { name: 'mobius-agent', version: '1.0.0' },
		}, timeoutMs);
		this.notify('notifications/initialized');

		const listResult = await this.request('tools/list', {}, timeoutMs);
		this.tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
		return this.tools;
	}

	notify(method, params) {
		if (!this.child || !this.child.stdin.writable) {
			return;
		}
		const payload = params === undefined
			? { jsonrpc: '2.0', method }
			: { jsonrpc: '2.0', method, params };
		this.child.stdin.write(JSON.stringify(payload) + '\n');
	}

	request(method, params = {}, timeoutMs = 45000) {
		if (!this.child || !this.child.stdin.writable) {
			return Promise.reject(new Error('Facade MCP bridge is not connected'));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Facade MCP request "${method}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
		});
	}

	async callTool(name, args = {}, timeoutMs = 45000) {
		const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
		if (result?.structuredContent) {
			return JSON.stringify(result.structuredContent);
		}
		const textParts = (result?.content || []).filter(c => c.type === 'text').map(c => c.text);
		return textParts.join('\n') || JSON.stringify(result);
	}

	asOpenAiTools() {
		return this.tools.map(tool => ({
			definition: {
				type: 'function',
				function: {
					name: `facade_${tool.name}`,
					description: `[Facade] ${tool.description || tool.name}`,
					parameters: tool.inputSchema || { type: 'object', properties: {} },
				},
			},
			execute: async args => this.callTool(tool.name, args),
		}));
	}

	close() {
		if (!this.child) {
			return;
		}
		try {
			this.child.stdin.end();
			this.child.kill();
		} catch {
			// Ignore close errors.
		}
		this.child = null;
	}
}
