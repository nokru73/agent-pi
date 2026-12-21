#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const cwd = process.cwd();
writeFileSync(path.join(cwd, 'fake-pi.pid'), `${process.pid}\n`);
writeFileSync(
  path.join(cwd, 'fake-pi-env.json'),
  `${JSON.stringify(
    {
      cwd,
      argv: process.argv,
      AGENT_PI_SESSION_WORKSPACE: process.env.AGENT_PI_SESSION_WORKSPACE ?? null,
      AGENT_PI_SESSION_SHELL_MODE: process.env.AGENT_PI_SESSION_SHELL_MODE ?? null,
      AGENT_PI_SESSION_ENABLE_WEB: process.env.AGENT_PI_SESSION_ENABLE_WEB ?? null,
      AGENT_PI_WEB_CONFIG_PATH: process.env.AGENT_PI_WEB_CONFIG_PATH ?? null,
      AGENT_PI_MODIFIED_FILES_LOG: process.env.AGENT_PI_MODIFIED_FILES_LOG ?? null,
      AGENT_PI_MAX_ADVICE_CALLS: process.env.AGENT_PI_MAX_ADVICE_CALLS ?? null,
      AGENT_PI_STUCK_REPEAT_THRESHOLD: process.env.AGENT_PI_STUCK_REPEAT_THRESHOLD ?? null,
      AGENT_PI_STUCK_ERROR_THRESHOLD: process.env.AGENT_PI_STUCK_ERROR_THRESHOLD ?? null,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,
    },
    null,
    2,
  )}\n`,
);

const transcriptPath = path.join(cwd, 'fake-pi-transcript.jsonl');
let readyForFollowUp = false;

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function record(line) {
  appendFileSync(transcriptPath, `${line}\n`);
}

function noteModified(relativePath) {
  const log = process.env.AGENT_PI_MODIFIED_FILES_LOG;
  if (typeof log === 'string' && log.length > 0) appendFileSync(log, `${relativePath}\n`);
}

function finish(summary) {
  readyForFollowUp = true;
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: summary }],
    usage: { input: 12, output: 7, totalTokens: 19 },
  };
  emit({ type: 'message_end', message });
  emit({ type: 'agent_end', messages: [message] });
}

function handlePrompt(msg) {
  emit({
    type: 'response',
    id: msg.id,
    command: 'prompt',
    success: true,
    data: { disposition: 'started' },
  });
  const text = typeof msg.message === 'string' ? msg.message : '';
  if (readyForFollowUp) {
    finish('Follow-up applied.');
    return;
  }
  if (text.includes('HANG_TURN')) return;
  if (text.includes('IMAGE_ATTACH')) {
    finish('Saw the image.');
    return;
  }
  if (text.includes('CONFIRM_CANCEL')) {
    emit({
      type: 'extension_ui_request',
      id: 'ui-confirm',
      method: 'confirm',
      title: 'Approve shell command?',
      message: 'rm -rf build',
    });
    return;
  }
  if (text.includes('CONFIRM_OK')) {
    emit({
      type: 'extension_ui_request',
      id: 'ui-confirm',
      method: 'confirm',
      title: 'Approve shell command?',
      message: 'rm -rf build',
    });
    return;
  }
  if (text.includes('INPUT_DIALOG')) {
    emit({
      type: 'extension_ui_request',
      id: 'ui-input',
      method: 'input',
      title: 'Project name',
      placeholder: 'name',
    });
    return;
  }
  if (text.includes('ADVICE_PAUSE')) {
    noteModified('src/changed.ts');
    emit({
      type: 'extension_ui_request',
      id: 'advice-1',
      method: 'input',
      title: JSON.stringify({
        trigger: 'model_request',
        question: 'How should add handle overflow?',
        whatTried: 'Tried returning a + b',
        error: 'TypeError: overflow',
        relevantFiles: ['src/math.ts'],
      }),
      placeholder: '__agent_pi_advice__',
    });
    return;
  }
  if (text.includes('EDITOR_DIALOG')) {
    emit({
      type: 'extension_ui_request',
      id: 'ui-editor',
      method: 'editor',
      title: 'Edit the note',
      message: 'Revise the summary',
    });
    return;
  }

  emit({ type: 'agent_start' });
  emit({ type: 'turn_start' });
  emit({ type: 'auto_compaction_start' });
  emit({ type: 'auto_compaction_end' });
  emit({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'README.md' } });
  emit({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', isError: false, result: {} });
  emit({ type: 'tool_execution_start', toolCallId: 'write-1', toolName: 'write', args: { path: 'src/api.ts' } });
  emit({ type: 'tool_execution_end', toolCallId: 'write-1', toolName: 'write', isError: false, result: {} });
  noteModified('src/api.ts');
  emit({
    type: 'tool_execution_start',
    toolCallId: 'web-1',
    toolName: 'web_search',
    args: { query: 'rest vs graphql' },
  });
  emit({ type: 'tool_execution_end', toolCallId: 'web-1', toolName: 'web_search', isError: false, result: {} });
  process.stdout.write('this is not json\n');
  emit({ type: 'extension_ui_request', method: 'setStatus', message: 'working' });
  emit({ type: 'extension_ui_request', id: 'notify-1', method: 'notify', message: 'thinking' });
  emit({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Use REST or GraphQL?',
    options: ['REST', 'GraphQL'],
  });
}

function handleUi(msg) {
  if (msg.id === 'advice-1') {
    if (msg.cancelled === true) {
      finish('Advice cancelled.');
      return;
    }
    const advice = typeof msg.value === 'string' ? msg.value : '';
    finish(`Advice applied: ${advice}`);
    return;
  }
  if (msg.cancelled === true) {
    finish('User cancelled the confirmation.');
    return;
  }
  if (msg.confirmed === true) {
    finish('User confirmed the action.');
    return;
  }
  if (msg.confirmed === false) {
    finish('User denied the action.');
    return;
  }
  const value = typeof msg.value === 'string' ? msg.value : '';
  finish(value === 'REST' ? 'Implemented the API with REST.' : `User reply: ${value}`);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  record(line);
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'get_state') {
    emit({
      type: 'response',
      id: msg.id,
      command: 'get_state',
      success: true,
      data: { model: { provider: 'qwen', id: 'qwen' } },
    });
    return;
  }
  if (msg.type === 'set_model') {
    emit({
      type: 'response',
      id: msg.id,
      command: 'set_model',
      success: true,
      data: { provider: msg.provider, id: msg.modelId },
    });
    return;
  }
  if (msg.type === 'abort') {
    emit({ type: 'response', id: msg.id, command: 'abort', success: true });
    process.exit(0);
  }
  if (msg.type === 'prompt') {
    handlePrompt(msg);
    return;
  }
  if (msg.type === 'extension_ui_response') handleUi(msg);
});
