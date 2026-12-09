'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chat, check, validateOptions } = require('../src/assistant');

const options = { provider: 'openai', endpoint: 'https://llm.example.test/v1/', model: 'creative-model', apiKey: 'fixture-not-a-real-key' };
const reply = { message: '已补充镜头与光线。', prompt: '开场：狐狸走进森林，镜头低位跟随；结尾：暖光穿过树梢，镜头缓缓推近。', shots: [] };
const frame = value => `data: ${JSON.stringify(value)}\r\n\r\n`;
const answerFrame = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });
const complete = frame(answerFrame({ content: JSON.stringify(reply) })) + frame(answerFrame({}, 'stop')) + 'data: [DONE]\r\n\r\n';
const input = { text: '优化提示词', kind: 'video', prompt: '狐狸', duration: 14, audio: true };

function stream(text) {
  const bytes = Buffer.from(text);
  const split = bytes.indexOf(Buffer.from('已')) + 1;
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, Math.max(1, split)));
      controller.enqueue(bytes.subarray(Math.max(1, split)));
      controller.close();
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('online providers enforce HTTPS and reject credentials, queries and invalid model IDs before sending', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('must not fetch'); });
  for (const endpoint of ['http://example.test/v1', 'https://user:pass@example.test/v1', 'https://example.test/v1?key=test', 'https://example.test/v1#key', 'not a url']) {
    assert.throws(() => validateOptions({ ...options, endpoint }), /HTTPS|地址/);
  }
  assert.throws(() => validateOptions({ ...options, provider: 'unknown' }), /不支持/);
  assert.throws(() => validateOptions({ ...options, model: 'bad model' }), /模型/);
  await assert.rejects(chat({ ...options, apiKey: '' }, [], input), /API Key/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('online model checks and SSE completions use main-process authentication and preserve validated creative output', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/models')) return Response.json({ data: [{ id: options.model }] });
    return stream(': keep-alive\r\n\r\n' + frame(answerFrame({ reasoning_content: '先确定构图。' })) + complete);
  });
  const checked = await check(options);
  assert.equal(checked.apiKey, undefined);
  assert.equal(checked.endpoint, 'https://llm.example.test/v1');
  const progress = [];
  const history = [{ role: 'user', text: '保持角色一致' }, { role: 'assistant', reply }];
  assert.deepEqual(await chat(options, history, input, event => progress.push(event)), { ...reply, thinking: '先确定构图。' });
  assert.equal(requests[0].url, 'https://llm.example.test/v1/models');
  const request = requests[1];
  assert.equal(request.url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(request.init.headers.Authorization, `Bearer ${options.apiKey}`);
  assert.equal(request.init.redirect, 'error');
  const body = JSON.parse(request.init.body);
  assert.equal(body.stream, true);
  assert.equal(body.options, undefined, 'Ollama CPU options must not be sent to online services');
  assert.equal(body.response_format.type, 'json_object');
  assert.match(body.messages[0].content, /14 秒.*视频节点/);
  assert.match(body.messages[0].content, /完整分镜脚本/);
  assert.match(body.messages[0].content, /不要提供双语版本或翻译/);
  assert.equal(body.messages[1].content, history[0].text);
  assert.equal(body.messages.at(-1).content, input.text);
  assert.equal(request.init.body.includes(options.apiKey), false);
  assert.deepEqual(progress, [{ phase: 'thinking', text: '先确定构图。' }, { phase: 'answering' }]);
});

test('online authentication failures redact keys and model checks reject unavailable models', async t => {
  let mode = 'auth';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'auth') return Response.json({ error: { message: `Invalid key ${options.apiKey}` } }, { status: 401 });
    if (mode === 'network') throw new Error(`request failed ${options.apiKey}`);
    return Response.json({ data: [{ id: 'other-model' }] });
  });
  await assert.rejects(check(options), error => /401/.test(error.message) && !error.message.includes(options.apiKey));
  mode = 'network';
  await assert.rejects(chat(options, [], input), error => /无法连接/.test(error.message) && !error.message.includes(options.apiKey));
  mode = 'models';
  await assert.rejects(check(options), /找不到/);
});

test('truncated, refused, malformed and oversized online completions never produce successful partial replies', async t => {
  let text;
  t.mock.method(globalThis, 'fetch', async () => stream(text));
  for (const [value, expected] of [
    [frame(answerFrame({ content: JSON.stringify(reply) })), /提前结束/],
    [frame(answerFrame({ content: JSON.stringify(reply) }, 'stop')), /提前结束/],
    [frame(answerFrame({}, 'length')), /输出上限/],
    [frame(answerFrame({ refusal: 'refused' })), /拒绝/],
    ['data: not json\r\n\r\n', /JSON/],
    [frame(answerFrame({ content: [] })), /格式无效/],
    [frame({ choices: [null] }), /格式无效/],
    [frame(answerFrame({ content: 'x'.repeat(65537) })), /过长/],
    [complete + frame(answerFrame({ content: 'extra' })), /完成标记/],
    [frame(answerFrame({ content: '{}' }, 'stop')) + 'data: [DONE]\r\n\r\n', /输出格式/]
  ]) {
    text = value;
    await assert.rejects(chat(options, [], input), expected);
  }
});
