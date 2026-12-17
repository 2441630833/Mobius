/**
 * Mobius Agent — OpenAI-compatible multi-step tool-calling loop with loop hygiene guards.
 * Zero external dependencies.
 */

export function buildSystemPrompt({ cwd, roleProfile = null, capabilities = null, facadeConnected = false } = {}) {
	const parts = [
		'You are Mobius Agent, a focused, action-oriented software engineering assistant running in a terminal.',
		`Workspace directory: ${cwd}`,
		'Use the provided tools to inspect files, make targeted edits, and verify changes with tests or build commands.',
		'Never fabricate file paths, command results, or test outcomes. Keep terminal responses concise and structured.',
	];

	if (capabilities) {
		const skillCount = capabilities.skills.size;
		const profileCount = capabilities.profiles.size;
		if (skillCount > 0 || profileCount > 0) {
			parts.push(
				`Mobius capabilities available: ${skillCount} skills and ${profileCount} ECC specialist profiles. ` +
				'Use list_skills and load_skill when domain guidance would help.',
			);
		}
	}

	if (facadeConnected) {
		parts.push(
			'Facade multi-agent orchestration tools (facade_*) are enabled. You can list, start, message, inspect, and stop sibling agents.',
		);
	}

	if (roleProfile) {
		parts.push(
			`\n## Active ECC Specialist Role: ${roleProfile.name}\n` +
			(roleProfile.description ? `Summary: ${roleProfile.description}\n\n` : '\n') +
			roleProfile.content,
		);
	}

	return parts.join('\n');
}

export async function runAgentTurn({
	modelConfig,
	messages,
	toolset,
	maxSteps = 30,
	signal = null,
	requestTimeoutMs = 120000,
	onToolStart = null,
	onToolResult = null,
	onText = null,
	fetchImpl = fetch,
} = {}) {
	let lastSignature = null;
	let repeatedCount = 0;

	for (let step = 1; step <= maxSteps; step++) {
		if (signal?.aborted) {
			throw new Error('Turn cancelled');
		}
		const reqSignal = signal
			? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
			: AbortSignal.timeout(requestTimeoutMs);

		const response = await fetchImpl(`${modelConfig.baseUrl}/chat/completions`, {
			method: 'POST',
			signal: reqSignal,
			headers: {
				Authorization: `Bearer ${modelConfig.apiKey}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: modelConfig.model,
				messages,
				tools: toolset.definitions,
				stream: false,
			}),
		});

		if (!response.ok) {
			const detail = await response.text().catch(() => '');
			throw new Error(`Model HTTP ${response.status}: ${detail.slice(0, 400)}`);
		}

		const body = await response.json();
		const assistantMessage = body?.choices?.[0]?.message;
		if (!assistantMessage) {
			throw new Error('Model response contained no assistant message');
		}

		messages.push(assistantMessage);

		const toolCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : [];
		if (toolCalls.length === 0) {
			const text = String(assistantMessage.content || '').trim();
			if (text && onText) {
				onText(text);
			}
			return { text, steps: step };
		}

		if (assistantMessage.content && String(assistantMessage.content).trim() && onText) {
			onText(String(assistantMessage.content).trim());
		}

		const signature = JSON.stringify(toolCalls.map(c => [c.function?.name, c.function?.arguments]));
		if (signature === lastSignature) {
			repeatedCount++;
		} else {
			lastSignature = signature;
			repeatedCount = 1;
		}

		for (const call of toolCalls) {
			if (signal?.aborted) {
				throw new Error('Turn cancelled');
			}
			const name = call.function?.name || 'unknown';
			let parsedArgs = {};
			let output;
			try {
				parsedArgs = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
			} catch (err) {
				output = `Error parsing tool arguments: ${err.message}`;
			}

			if (output === undefined) {
				if (onToolStart) {
					onToolStart({ step, name, args: parsedArgs });
				}
				if (repeatedCount >= 3) {
					output = 'Loop guard: identical tool call repeated 3 times in a row. Change strategy or respond directly to the user.';
				} else {
					try {
						output = await toolset.execute(name, parsedArgs, { signal });
					} catch (err) {
						output = `Tool error (${name}): ${err.message}`;
					}
				}
			}

			const truncated = String(output ?? '').slice(0, 32000);
			if (onToolResult) {
				onToolResult({ step, name, output: truncated });
			}
			messages.push({
				role: 'tool',
				tool_call_id: call.id,
				content: truncated,
			});
		}
	}

	const exhausted = `Reached max steps (${maxSteps}) without a final response. Ask me to continue or narrow the task.`;
	if (onText) {
		onText(exhausted);
	}
	return { text: exhausted, steps: maxSteps, limitReached: true };
}
