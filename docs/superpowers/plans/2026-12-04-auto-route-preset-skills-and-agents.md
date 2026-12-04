# Automatic Intent Routing & Front-End Chat Display for Mobius Preset Skills and Agents

## Root cause

1. **Auto-routed skills are never activated into model context.**
   `buildContinueSkillsContextFast` and `buildContinueSkillsContext` in
   `vscode/src/vs/workbench/contrib/continue/browser/continueSkillsContext.ts`
   only emit passive `<skill-reference>` stubs telling the model "this is not a
   mounted skill... ignore it if not relevant". `CURRENT_REQUEST_PRIORITY` in
   `continueChatAgent.ts` reinforces ignoring auto-routed skills, and
   `continueCopilotToolsBridge.ts` blocks `skill` / `read_skill` as unsupported
   dead-end tools. As a result, matched preset skills are almost never loaded or
   applied.
2. **Startup race and incomplete discovery for preset skills.**
   `ContinueChatAgent` starts skill warmup in `WorkbenchPhase.BlockStartup`
   before `ContinueEccWorkflowContribution` registers ECC's 311 skills & 71
   agents in `WorkbenchPhase.BlockRestore`, and never invalidates its warm cache
   on `promptsService.onDidChangeSkills` or workspace changes. Additionally,
   Mobius's 22 built-in workflow skills (`vs/sessions/skills/*`) are only
   discovered in the Sessions window (`AgenticPromptsService`), and bundled
   `ppt-master` is not registered as a `PromptsType.skill` provider.
3. **No real intent-based routing or activation for Mobius preset agents.**
   `scripts/ecc-agent-preflight.js` only queries `ECC/scripts/consult.js`, whose
   manifest covers only 16 skills and 12 agents (missing 295 ECC skills and 59
   ECC agents) and leaks irrelevant language-specific agents like
   `fsharp-reviewer` into TypeScript prompts. Even when `matchedAgents` is
   non-empty, `buildEccAdvisory` drops it, no `<available-agents>` catalog is
   provided, no specialist agent profile is auto-activated, `invokeByToolId`
   omits `modelId` when invoking `runSubagent`, and `ContinueChatAgent.invoke()`
   lacks subagent recursion isolation.
4. **Over-broad `hasWebSearchIntent` suppresses skill/agent routing.**
   Engineering requests mentioning words like `openai`, `claude`, `gemini`,
   `latest`, `release`, or `模型` are misclassified as web-search queries,
   returning an empty skills context.
5. **Front-end chat visibility is fragmented and plain text.**
   The chat area prints separate raw lines (`ECC preflight...`,
   `Automatic routing...`, and `Selection results... none`) without clickable
   links, structured badges, or clear live indication of which preset skills and
   agents were auto-activated or invoked.

## Goal

- Discover and keep fresh ALL Mobius preset skills (bundled `vs/sessions/skills`,
  bundled `ppt-master`, staged `ECC/skills`, workspace `.agents/skills`, and
  self-evolved `.agents/skills/auto`) and ALL preset agents (bundled `Chip`,
  `PPT`, `Plan`, staged `ECC/agents`, and workspace custom agents).
- Automatically match and activate high-confidence preset skills and the best
  matching specialist preset agent based on bilingual (EN + ZH) user intent and
  project stack, with strict language/conversational guardrails to prevent false
  positives.
- Provide working `use_skill` (plus `skill`/`read_skill` aliases), `use_agent`,
  and properly wired `runSubagent` tools so the model can invoke any preset
  skill or specialist agent mid-turn as well.
- Display called/activated skills and agents clearly in the front chat
  interaction area with a unified styled routing card (codicons, clickable file
  links, match reasons), live tool/subagent invocation rows, native chat
  references, and a concise end-of-turn capabilities summary.
- Propagate auto-routing to both the Continue and DeepSeek agent harnesses.

## Non-goals

- Do not modify files inside the `ECC` git submodule itself.
- Do not re-enable retired Game mode / Godot auto-launch.
- Do not fabricate skill/agent usage in the UI when nothing was actually loaded
  or invoked.
- Do not modify unrelated submodules or user settings/credentials.

## Tasks

1. [x] Fix preset skill/agent discovery and cache freshness:
   - Move `ContinueEccWorkflowContribution` to `WorkbenchPhase.BlockStartup` in
     `vscode/src/vs/workbench/contrib/continue/browser/continueEccWorkflow.ts`
     and include `matchedAgents` in `buildEccAdvisory`.
   - Register bundled Mobius preset skills (`ppt-master` + `vs/sessions/skills`)
     and `Plan` agent in
     `vscode/src/vs/workbench/contrib/continue/browser/continueMobiusBundledAgents.ts`.
   - Add `invalidate()` and expanded bilingual glossary to
     `vscode/src/vs/workbench/contrib/continue/browser/continueSkillEmbeddings.ts`.
2. [x] Optimize intent-based skill auto-routing & auto-activation in
   `vscode/src/vs/workbench/contrib/continue/browser/continueSkillsContext.ts`:
   - Add calibrated two-tier auto-activation (`AUTO_ACTIVATE_SCORE_THRESHOLD`,
     `MAX_AUTO_ACTIVE_SKILLS`) injecting sanitized `<skill-context source="auto-routed">`
     for high-confidence matches and `<skill-reference>` for secondary candidates.
   - Narrow `hasWebSearchIntent` so engineering/review/audit/design/test/PPT/Chip
     tasks are never blocked from skill routing.
   - Expand `INTENT_HINTS` for full preset skill coverage and update `<skills>`
     catalog guidance for `use_skill`.
3. [x] Create `vscode/src/vs/workbench/contrib/continue/browser/continueAgentRouter.ts`
   for bilingual + stack-aware + language-gated preset agent auto-routing across
   all registered custom agents (71 ECC agents + Mobius bundled + workspace),
   producing `<active-agent>` and `<available-agents>` context.
4. [x] Add `use_skill` and `use_agent` tools in `continueAgentToolsBridge.ts`,
   propagate `modelId` in `continueCopilotToolsBridge.ts` for `runSubagent`,
   remove dead-end blocking for `skill`/`read_skill` in `ContinueChatAgent._executeTool`,
   and add subagent isolation in `ContinueChatAgent.invoke()`.
5. [x] Build rich front-end chat UI display in `continueSelectionEvidence.ts`,
   `continueChatAgent.ts`, `continueAgentHarness.ts`, `continueDeepSeekHarness.ts`,
   and `media/continueChat.css`:
   - Unified `formatAutoRoutingCard` with theme icons, clickable file links,
     active agent, active skills, optional suggestions, and detected stack.
   - Native `reference` progress entries for loaded skill/agent files.
   - Friendly tool display labels for `use_skill`, `use_agent`, `ecc_skill`, and
     `runSubagent`.
   - Concise `formatCapabilitiesUsedSummary` footer when capabilities were used
     and clean honest status otherwise.
6. [x] Upgrade `scripts/ecc-agent-preflight.js` to scan full `ECC/skills` and
   `ECC/agents` catalogs with language gating + expanded CJK glossary, and
   update `scripts/smoke-test-linux.mjs` assertions accordingly.
7. [x] Update and add unit tests:
   - `vscode/src/vs/workbench/contrib/continue/test/browser/continueSkillsContext.test.ts`
   - `vscode/src/vs/workbench/contrib/continue/test/browser/continueAgentRouter.test.ts` (new)
   - `vscode/src/vs/workbench/contrib/continue/test/browser/continueSelectionEvidence.test.ts`
   - `vscode/src/vs/workbench/contrib/continue/test/browser/continueEccWorkflow.test.ts`
   - `scripts/ecc-agent-preflight.test.mjs`
   Run `npm run typecheck-client`, compile client output, run all browser unit
   tests and `node --test scripts/ecc-agent-preflight.test.mjs`.
   *(Verified: `typecheck-client` 0 errors, `transpile-client-esbuild` clean, all 18 continue browser test suites 132/132 passing, `ecc-agent-preflight.test.mjs` 5/5 passing, `smoke-test-linux.mjs` syntax OK.)*
8. [x] Commit verified changes cleanly in `vscode` submodule and root `Mobius`
   repository using UTF-8 safe commits and verify `git status --short`.

## Acceptance criteria

- Sending a Chinese or English request in Mobius Chat automatically matches and
  activates high-confidence Mobius preset skills (`<skill-context source="auto-routed">`)
  and the best specialist preset agent (`<active-agent source="auto-routed">`),
  without false-positive language-mismatched agents (e.g. `fsharp-reviewer` on
  TypeScript) or conversational hijacks.
- Calling `use_skill` / `skill` / `use_agent` / `ecc_skill` / `runSubagent`
  mid-turn resolves real Mobius preset skills and agents cleanly.
- The front chat interaction area clearly displays the matched/activated skills
  and agents with clickable file links, live tool call status, and an honest
  capabilities-used summary.
- `npm --prefix vscode run typecheck-client` exits 0 with zero errors.
- All Continue browser unit tests (`continueSkillsContext`,
  `continueAgentRouter`, `continueSelectionEvidence`, `continueEccWorkflow`,
  `continueMobiusModeRouting`) and `node --test scripts/ecc-agent-preflight.test.mjs`
  pass.
- Clean UTF-8 git commits in `vscode` and root repository with clean `git status --short`.
