import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const gate = join(process.cwd(), 'plugins/pstack/hooks/herdr-agent-gate.sh');
const fixtures = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture({ herdr = false, bun = false, bunInHome = false, dispatcher = true, turnCheck = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pstack-herdr-gate-'));
  fixtures.push(root);
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const plugin = join(root, 'plugin');
  mkdirSync(bin);
  mkdirSync(home);
  mkdirSync(join(plugin, 'skills', 'poteto-mode', 'scripts', 'herdr'), { recursive: true });
  if (dispatcher) writeFileSync(join(plugin, 'skills', 'poteto-mode', 'scripts', 'herdr', 'dispatch.ts'), '');
  const stub = (path) => {
    writeFileSync(path, '#!/bin/sh\nexit 0\n');
    chmodSync(path, 0o755);
  };
  if (herdr) stub(join(bin, 'herdr'));
  if (turnCheck) {
    // The turn check runs for real: the gate gets the bun running this test and the shipped checker.
    symlinkSync(process.execPath, join(bin, 'bun'));
    mkdirSync(join(plugin, 'hooks'));
    copyFileSync(join(process.cwd(), 'plugins/pstack/hooks/herdr-agent-gate-turn.mjs'), join(plugin, 'hooks', 'herdr-agent-gate-turn.mjs'));
  } else if (bun) stub(join(bin, 'bun'));
  if (bunInHome) {
    mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
    stub(join(home, '.bun', 'bin', 'bun'));
  }
  return { root, bin, home, plugin };
}

function run(env, { bin, home, plugin }, input = { tool_name: 'Agent', tool_input: {} }) {
  const stdout = execFileSync('/bin/bash', [gate], {
    encoding: 'utf8',
    input: JSON.stringify(input),
    env: { PATH: bin, HOME: home, CLAUDE_PLUGIN_ROOT: plugin, ...env },
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

test('outside Herdr the gate is silent', () => {
  assert.equal(run({}, fixture({ herdr: true, bun: true })), null);
});

test('inside Herdr with herdr and bun on PATH the Agent tool is denied', () => {
  const fx = fixture({ herdr: true, bun: true });
  const out = run({ HERDR_ENV: '1' }, fx);
  const decision = out.hookSpecificOutput;
  assert.equal(decision.hookEventName, 'PreToolUse');
  assert.equal(decision.permissionDecision, 'deny');
  assert.ok(decision.permissionDecisionReason.includes(`${fx.bin}/bun ${fx.plugin}/skills/poteto-mode/scripts/herdr/dispatch.ts`));
  assert.ok(decision.permissionDecisionReason.includes(`${fx.plugin}/skills/poteto-mode/references/herdr-tools.md`));
  assert.match(decision.permissionDecisionReason, /restart Claude Code with PSTACK_HERDR_ALLOW_NATIVE_AGENT=1/);
  assert.ok(decision.permissionDecisionReason.includes(`${fx.bin}/bun ${fx.plugin}/skills/poteto-mode/scripts/herdr/dispatch.ts --next <agent-name>`));
  assert.match(decision.permissionDecisionReason, /never sleep and re-check/);
});

test('a bun that lives only in ~/.bun/bin is named by full path', () => {
  const fx = fixture({ herdr: true, bunInHome: true });
  const out = run({ HERDR_ENV: '1' }, fx);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes(`${fx.home}/.bun/bin/bun ${fx.plugin}/skills/poteto-mode/scripts/herdr/dispatch.ts`));
});

test('a missing dispatcher allows the Agent tool with a note instead of a dead command', () => {
  const out = run({ HERDR_ENV: '1' }, fixture({ herdr: true, bun: true, dispatcher: false }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /dispatcher is not readable/);
});

test('an unset CLAUDE_PLUGIN_ROOT allows the Agent tool with a note', () => {
  const out = run({ HERDR_ENV: '1', CLAUDE_PLUGIN_ROOT: '' }, fixture({ herdr: true, bun: true }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /CLAUDE_PLUGIN_ROOT is unset/);
});

test('control characters in paths cannot break the JSON', () => {
  const fx = fixture({ herdr: true, bun: true });
  const out = run({ HERDR_ENV: '1', HOME: `${fx.home}\n"x` }, fx);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('inside Herdr without the herdr binary the Agent tool is allowed with a note', () => {
  const out = run({ HERDR_ENV: '1' }, fixture({ bun: true }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /herdr.*not on PATH/i);
});

test('inside Herdr without bun the Agent tool is allowed with a note', () => {
  const out = run({ HERDR_ENV: '1' }, fixture({ herdr: true }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /bun/);
  assert.match(out.systemMessage, /bun\.sh/);
});

test('PSTACK_HERDR_ALLOW_NATIVE_AGENT=1 bypasses the gate silently', () => {
  assert.equal(run({ HERDR_ENV: '1', PSTACK_HERDR_ALLOW_NATIVE_AGENT: '1' }, fixture({ herdr: true, bun: true })), null);
});

test('in a Herdr app terminal with bun the Agent tool is denied without the herdr binary', () => {
  const fx = fixture({ bun: true });
  const out = run({ HC_TERMINAL_ID: 't7', HC_TERMINAL_SOCKET: '/tmp/hc.sock' }, fx);
  const decision = out.hookSpecificOutput;
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /Herdr session \(Herdr app terminal t7\)/);
  assert.ok(decision.permissionDecisionReason.includes(`${fx.bin}/bun ${fx.plugin}/skills/poteto-mode/scripts/herdr/dispatch.ts --next <agent-name>`));
});

test('a Herdr app terminal without its socket allows the Agent tool with a note', () => {
  const out = run({ HC_TERMINAL_ID: 't7' }, fixture({ bun: true }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /HC_TERMINAL_SOCKET is unset/);
});

test('a Herdr app terminal without bun allows the Agent tool with a note', () => {
  const out = run({ HC_TERMINAL_ID: 't7', HC_TERMINAL_SOCKET: '/tmp/hc.sock' }, fixture({}));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /Herdr app terminal t7 but bun is not installed/);
});

test('PSTACK_HERDR_ALLOW_NATIVE_AGENT=1 bypasses the gate in a Herdr app terminal', () => {
  assert.equal(
    run({ HC_TERMINAL_ID: 't7', HC_TERMINAL_SOCKET: '/tmp/hc.sock', PSTACK_HERDR_ALLOW_NATIVE_AGENT: '1' }, fixture({ bun: true })),
    null
  );
});

test('a Herdr TUI pane inside a Herdr app terminal still needs the herdr binary', () => {
  const out = run({ HERDR_ENV: '1', HC_TERMINAL_ID: 't7', HC_TERMINAL_SOCKET: '/tmp/hc.sock' }, fixture({ bun: true }));
  assert.equal(out.hookSpecificOutput, undefined);
  assert.match(out.systemMessage, /herdr.*not on PATH/i);
});

// Transcript entries in the shape Claude Code writes them.
const prompt = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const skillCall = (skill) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill } }] },
});
const skillBody = { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] } };
const toolResult = {
  type: 'user',
  toolUseResult: {},
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
};
const notification = prompt('<task-notification> <task-id>b1</task-id> </task-notification>');

function turn(entries, { subagent_type } = {}) {
  const fx = fixture({ herdr: true, turnCheck: true });
  const transcript = join(fx.root, 'transcript.jsonl');
  writeFileSync(transcript, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return run({ HERDR_ENV: '1' }, fx, {
    tool_name: 'Agent',
    transcript_path: transcript,
    tool_input: { prompt: 'p', ...(subagent_type ? { subagent_type } : {}) },
  });
}

const denied = (out) => {
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /with a pstack skill active this turn/);
};

test('a turn with no pstack skill keeps the native Agent tool', () => {
  assert.equal(turn([prompt('find the flaky test'), skillCall('other-plugin:review'), toolResult]), null);
});

test('a pstack skill the model loaded this turn sends delegation through Herdr', () => {
  denied(turn([prompt('fix the bug'), skillCall('pstack:poteto-mode'), skillBody, toolResult]));
});

test('a pstack skill the user typed this turn sends delegation through Herdr', () => {
  denied(turn([prompt('<command-message>pstack:thermos</command-message> <command-name>/pstack:thermos</command-name>'), skillBody, toolResult]));
});

test('a background task notification does not end the pstack turn', () => {
  denied(turn([prompt('fix the bug'), skillCall('pstack:swarm'), toolResult, notification, toolResult]));
});

test('a pstack skill from an earlier turn does not gate a later one', () => {
  assert.equal(turn([prompt('fix the bug'), skillCall('pstack:poteto-mode'), toolResult, prompt('now explain the auth flow')]), null);
});

test('a pstack subagent type is gated even without a pstack skill this turn', () => {
  denied(turn([prompt('review this')], { subagent_type: 'pstack:comment-sicko' }));
});

test('an unreadable transcript keeps the gate closed', () => {
  const fx = fixture({ herdr: true, turnCheck: true });
  const out = run({ HERDR_ENV: '1' }, fx, { tool_name: 'Agent', transcript_path: join(fx.root, 'missing.jsonl'), tool_input: {} });
  denied(out);
});
