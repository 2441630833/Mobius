import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeepSeekAgentHarness } from '../../vscode/out/vs/workbench/contrib/continue/browser/continueDeepSeekHarness.js';

// Run after scripts/compile-vscode.ps1. Only the provider and editor services are fakes.
for (const [title, modelLed, repeat, expected] of [
	['model-led runs beyond 25 steps', true, false, 26],
	['guided mode retains the step limit', false, false, 25],
	['unchanged calls stop an unproductive loop', true, true, 8],
]) {
	test(title, async () => {
		let steps = 0;
		let calls = 0;
		const pluginTools = [{ type: 'function', function: { name: 'dsh_glob' } }];
		const languageModelsService = {
			async sendChatRequest(id, extension, messages, options) {
				for (const name of ['list_workspace_tools', 'create_workspace_tool', 'dsh_glob']) {
					assert.equal(options.tools.filter(tool => tool.function.name === name).length, 1, name);
				}
				if (steps) {
					const result = messages.flatMap(message => message.content).filter(part => part.type === 'tool_result').at(-1);
					assert.equal(result.toolCallId, 'call-' + steps);
					assert.equal(result.isError, true);
				}
				steps++;
				return { stream: [steps > 26 ? { type: 'text', value: 'done' } : {
					type: 'tool_use', name: 'dsh_glob', parameters: { pattern: repeat ? 'x' : String(steps) }, toolCallId: 'call-' + steps,
				}] };
			},
		};
		await new DeepSeekAgentHarness().executeTurn({
			request: { requestId: 'id', message: 'search' },
			history: [], progress() {}, token: {}, pluginTools, modelId: 'test',
			services: {
				configurationService: { getValue: () => modelLed },
				commandService: { executeCommand: async () => [{ type: 'function', function: { name: 'example' } }] },
				languageModelToolsService: { getTool() {}, getAllToolsIncludingDisabled: () => [], hasToolImplementation: () => false },
				logService: { info() {}, trace() {}, warn() {}, error(e) { throw Error(e); } },
				languageModelsService,
			},
			executeTool: async () => {
				calls++;
				return { ok: false, text: 'No match' };
			},
		});
		assert.equal(calls, expected);
		assert.equal(steps, expected === 26 ? 27 : expected);
	});
}
