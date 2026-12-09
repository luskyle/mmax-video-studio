'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assistant = require('../src/assistant');
const { CopilotAssistant } = require('../src/copilot-assistant');

const options = { provider: 'copilot', model: 'creative-fixture' };
const reply = { message: '保持角色一致，突出雨后光线。', prompt: '开场：狐狸走进森林；结尾：镜头推近阳光下的狐狸。', shots: [] };
const input = { kind: 'video', text: '润色森林中的狐狸', prompt: 'Original fox prompt', duration: 5, audio: false };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-copilot-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = { sessions: [], deleted: [], cancelled: [], sends: [], stopped: 0, aborted: 0 };
  let handler = () => {};
  const client = {
    authenticated: true,
    start: async () => {},
    stop: async () => { calls.stopped++; return []; },
    getAuthStatus: async () => ({ isAuthenticated: client.authenticated, login: 'fixture-user', token: 'never-public' }),
    listModels: async () => [{ id: options.model, name: 'Creative fixture' }, { id: 'blocked', policy: { state: 'disabled' } }],
    deleteSession: async id => { calls.deleted.push(id); },
    createSession: async value => {
      calls.sessions.push(value);
      return {
        sessionId: `fixture-session-${calls.sessions.length}`,
        rpc: { accounts: { login: {
          begin: async value => {
            assert.deepEqual(value, { kind: 'gitHub', method: 'device-code' });
            return { flowId: 'private-flow', step: client.loginStep };
          },
          advance: async () => client.advance(),
          cancel: async value => { calls.cancelled.push(value); }
        } } },
        on: callback => { handler = callback; return () => { handler = () => {}; }; },
        abort: async () => { calls.aborted++; },
        sendAndWait: async (value, timeout) => {
          calls.sends.push({ value, timeout });
          handler({ type: 'assistant.reasoning_delta', data: { deltaContent: '先统一镜头光线。' } });
          handler({ type: 'assistant.message_delta', data: { deltaContent: client.deltaContent } });
          return client.send();
        }
      };
    },
    loginStep: { kind: 'device-code', userCode: 'TEST-CODE', verificationUri: 'https://github.com/login/device', expiresIn: 600 },
    deltaContent: '{"message":',
    advance: async () => ({ kind: 'completed', result: { status: 'completed' } }),
    send: async () => ({ data: { content: JSON.stringify(reply) } })
  };
  const service = new CopilotAssistant(directory, () => client);
  return { service, client, calls };
}

test('Copilot dispatch preserves shared context, structured output, streaming and text-only isolation', async t => {
  const { service, calls } = fixture(t);
  const progress = [];
  const history = [{ role: 'user', text: '保持狐狸角色' }, { role: 'assistant', reply }];
  const result = await assistant.chat(options, history, input, event => progress.push(event), service);
  assert.deepEqual(result, { ...reply, thinking: '先统一镜头光线。' });
  assert.deepEqual(progress.map(event => event.phase), ['thinking', 'answering']);
  const session = calls.sessions[0];
  assert.deepEqual(session.tools.availableTools, []);
  assert.equal(session.enableConfigDiscovery, false);
  assert.equal(session.instructions.skipCustomInstructions, true);
  assert.equal(session.git.enableHostGitOperations, false);
  assert.equal(session.state.enableCrossSessionStore, false);
  assert.equal(session.state.memory.enabled, false);
  assert.equal(session.permissions.onRequest().kind, 'denied-by-rules');
  assert.equal(session.model, options.model);
  assert.match(session.systemMessage.content, /Original fox prompt/);
  assert.match(session.systemMessage.content, /5 秒.*视频节点/);
  assert.match(session.systemMessage.content, /完整分镜脚本/);
  assert.match(session.systemMessage.content, /不要提供双语版本或翻译/);
  const sent = calls.sends[0];
  assert.equal(sent.timeout, 300000);
  assert.equal(sent.value.responseSchema.additionalProperties, false);
  assert.deepEqual(JSON.parse(sent.value.prompt).conversation.map(item => item.role), ['user', 'assistant', 'user']);
  assert.deepEqual(calls.deleted, ['fixture-session-1']);
  await service.stop();
  assert.equal(calls.stopped, 1);
});

test('Copilot authentication and model policy failures cannot produce a creative request', async t => {
  const { service, client, calls } = fixture(t);
  client.authenticated = false;
  await assert.rejects(assistant.check(options, service), /先登录/);
  client.authenticated = true;
  await assert.rejects(assistant.chat({ ...options, model: 'blocked' }, [], input, undefined, service), /无权使用/);
  assert.equal(calls.sessions.length, 0);
  assert.deepEqual((await service.models()).models.map(model => model.id), [options.model]);
  assert.equal((await service.check({ ...options, model: 'auto' })).model, 'auto');
  client.listModels = async () => [];
  await assert.rejects(service.check({ ...options, model: 'auto' }), /没有可用模型/);
  await service.stop();
});

test('Copilot malformed replies and SDK failures are explicit and always remove temporary sessions', async t => {
  const { service, client, calls } = fixture(t);
  for (const [send, pattern] of [
    [async () => ({ data: { content: 'not JSON' } }), /创作 JSON/],
    [async () => ({ data: { content: '{"message":""}' } }), /输出格式无效/],
    [async () => undefined, /完整回复/],
    [async () => ({ data: { content: 'x'.repeat(65537) } }), /内容过长/],
    [async () => { throw new Error('SDK timeout fixture'); }, /timeout fixture/]
  ]) {
    client.send = send;
    await assert.rejects(assistant.chat(options, [], input, undefined, service), pattern);
  }
  assert.equal(calls.deleted.length, 5);
  assert.equal(new Set(calls.deleted).size, 5);
  assert.equal(calls.aborted, 3, 'empty, oversized and failed SDK responses must abort before deleting');
  await service.stop();
});

test('GitHub device login exposes only code and URL, completes and deletes its auth session', async t => {
  const { service, calls } = fixture(t);
  const status = await service.beginLogin();
  assert.equal(status.pending.userCode, 'TEST-CODE');
  assert.equal(status.pending.verificationUri, 'https://github.com/login/device');
  assert.equal(JSON.stringify(status).includes('private-flow'), false);
  assert.equal(JSON.stringify(status).includes('never-public'), false);
  await assert.rejects(service.beginLogin(), /已有/);
  assert.equal((await service.finishLogin()).authenticated, true);
  assert.equal((await service.status()).pending, null);
  assert.deepEqual(calls.cancelled, [], 'completed SDK flows must not be cancelled again');
  assert.equal(calls.deleted.length, 1);
  await service.stop();
});

test('oversized Copilot streams abort without waiting for a stalled SDK completion', { timeout: 1000 }, async t => {
  const { service, client, calls } = fixture(t);
  client.deltaContent = 'x'.repeat(65537);
  client.send = () => new Promise(() => {});
  await assert.rejects(assistant.chat(options, [], input, undefined, service), /内容过长/);
  assert.equal(calls.aborted, 1);
  assert.equal(calls.deleted.length, 1);
  await service.stop();
});

test('unsafe login URLs and plaintext credential storage are rejected and cancelled', async t => {
  const { service, client, calls } = fixture(t);
  client.loginStep.verificationUri = 'https://github.com.evil.example/login';
  await assert.rejects(service.beginLogin(), /非 GitHub/);
  client.loginStep.verificationUri = 'https://github.com/login/device';
  await service.beginLogin();
  client.advance = async () => ({ kind: 'completed', result: { status: 'needs-plaintext-consent' } });
  await assert.rejects(service.finishLogin(), /明文/);
  assert.equal(calls.cancelled.length, 2);
  assert.equal(calls.deleted.length, 2);
  assert.equal(service.login, null);
  await service.stop();
});

test('pending device login can be cancelled while the official runtime waits for authorization', async t => {
  const { service, client, calls } = fixture(t);
  let finish;
  client.advance = () => new Promise(resolve => { finish = resolve; });
  await service.beginLogin();
  const waiting = service.finishLogin();
  await assert.rejects(service.finishLogin(), /重复提交/);
  await service.cancelLogin();
  finish({ kind: 'completed', result: { status: 'completed' } });
  await assert.rejects(waiting, /已取消/);
  assert.equal(calls.deleted.length, 1);
  assert.equal(service.login, null);
  await service.stop();
});
