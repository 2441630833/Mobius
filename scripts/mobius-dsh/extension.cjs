const vscode = require('vscode');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const sessions = new Map();

async function connect(cwd) {
	const client = new Client({ name: 'mobius', version: '1.0.0' });
	const transport = new StdioClientTransport({
		command: 'node',
		// Resolve the runtime from the extension directory, never a workspace executable.
		args: [path.join(__dirname, 'server.mjs'), cwd],
		cwd: __dirname,
	});
	try {
		await client.connect(transport, { timeout: 10000 });
		return client;
	} catch (error) {
		await client.close();
		throw error;
	}
}

async function close(id) {
	const session = sessions.get(id);
	if (session) {
		sessions.delete(id);
		session.controller.abort();
		await session.client.then(client => client.close(), () => {});
	}
}

exports.activate = context => {
	const register = (name, handler) => context.subscriptions.push(vscode.commands.registerCommand('mobius.dsh.' + name, handler));
	register('list', async (id, cwd) => {
		if (!vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd))) {
			return [];
		}
		await close(id);
		const session = { cwd, client: connect(cwd), controller: new AbortController() };
		sessions.set(id, session);
		try {
			const client = await session.client;
			const { tools } = await client.listTools({}, { signal: session.controller.signal });
			return tools.map(tool => ({
				type: 'function',
				function: { name: 'dsh_' + tool.name, description: tool.description, parameters: tool.inputSchema },
			}));
		} catch (error) {
			await close(id);
			throw error;
		}
	});
	register('call', async (id, name, args) => {
		const session = sessions.get(id);
		if (!session || !vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(vscode.Uri.file(session.cwd))) {
			throw new Error('DeepSeek tool session unavailable');
		}
		const client = await session.client;
		const result = await client.callTool({ name, arguments: args }, undefined, { signal: session.controller.signal });
		return { ok: !result.isError, text: result.content.map(item => item.text).join('\n') };
	});
	register('close', close);
};

exports.deactivate = () => Promise.all([...sessions.keys()].map(close));
