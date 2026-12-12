const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

test('trusted requests run isolated DeepSeek search sessions and release them', async t => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mobius-dsh-'));
	const commands = {};
	const workspace = { isTrusted: false, getWorkspaceFolder: cwd => cwd === root };
	const vscode = {
		workspace,
		Uri: { file: cwd => cwd },
		commands: { registerCommand: (id, fn) => commands[id.split('.').pop()] = fn },
	};
	const original = Module._load;
	t.mock.method(Module, '_load', function (id, ...args) {
		return id === 'vscode' ? vscode : original.call(this, id, ...args);
	});
	const extension = require('./extension.cjs');
	extension.activate({ subscriptions: [] });
	t.after(async () => {
		await extension.deactivate();
		await fs.rm(root, { recursive: true, force: true });
	});
	await fs.writeFile(path.join(root, 'example.txt'), 'needle');
	assert.deepEqual(await commands.list('test', root), []);
	workspace.isTrusted = true;
	assert.deepEqual(await commands.list('test', os.tmpdir()), []);
	const tools = await commands.list('test', root);
	assert.deepEqual(tools.map(t => t.function.name).sort(), ['dsh_glob', 'dsh_grep']);
	const files = await commands.call('test', 'glob', { pattern: '*.txt' });
	assert.ok(files.ok, files.text);
	assert.match(files.text, /example.txt/);
	const matches = await commands.call('test', 'grep', { pattern: 'needle', path: 'example.txt' });
	assert.ok(matches.ok, matches.text);
	assert.match(matches.text, /needle/);
	await assert.rejects(commands.call('other', 'glob', {}), /unavailable/);
	await assert.rejects(commands.call('test', 'glob', { pattern: '*', path: '..' }), /inside this workspace/);
	await assert.rejects(commands.call('test', 'unknown', {}), /Unknown DeepSeek tool/);
	await commands.close('test');
	await assert.rejects(commands.call('test', 'glob', {}), /unavailable/);
});
