import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local';
import * as Search from '@deepseek-ai/dsh-tool-fs-search';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const root = await realpath(process.argv[2] ?? process.cwd());
process.chdir(root);
const ctx = new Context();
ctx.provide('workingDirectory', {
	defaultDirectory: root,
	get: () => root,
	ensure: async () => root,
});
await ctx.plugin(SystemPrompt);
await ctx.plugin(Tools);
await ctx.plugin(NativeExecutor);
await ctx.plugin(LocalSubprocess);
await ctx.plugin(Search, { sampleOverCapGlobResults: true });

const server = new Server({ name: 'mobius-dsh', version: '1.0.0' }, { capabilities: { tools: {} } });
const tools = ctx.tools.schemas().filter(tool => ['glob', 'grep'].includes(tool.name));
server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: tools.map(tool => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters,
		annotations: { readOnlyHint: true },
	})),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, requestId }) => {
	if (!tools.some(tool => tool.name === params.name)) {
		throw new Error('Unknown DeepSeek tool');
	}
	const args = { ...params.arguments };
	if (args.path !== undefined) {
		const location = await realpath(resolve(root, args.path));
		const local = relative(root, location);
		if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) {
			throw new Error('Search path must be inside this workspace.');
		}
		args.path = location;
	}
	const batch = await ctx.tools.execute({
		calls: [{ type: 'tool-call', id: String(requestId), name: params.name, arguments: JSON.stringify(args) }],
		signal,
	});
	const result = batch.results[0].result;
	return { content: result.content, isError: result.isError };
});
server.onclose = () => ctx.fiber.dispose();
process.stdin.once('end', () => void server.close());
await server.connect(new StdioServerTransport());
