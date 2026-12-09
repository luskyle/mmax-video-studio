'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { validateOptions, chat, check } = require('../src/assistant');

async function fixture(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = data ? JSON.parse(data) : undefined;
    requests.push({ route: req.url, body });
    res.setHeader('Content-Type', 'application/json');
    if (respond && respond(req, res, body)) return;
    if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
    else if (req.url === '/api/show') res.end(JSON.stringify({ capabilities: ['completion'] }));
    else res.end(JSON.stringify({ message: { content: JSON.stringify(reply) }, done: true }) + '\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { options: { endpoint: `http://127.0.0.1:${server.address().port}`, model: 'qwen3:8b' }, requests };
}

const reply = {
  message: '已细化雨后森林的镜头。',
  prompt: '0–5秒：雨后森林中，狐狸沿湿润小径前行，镜头低机位跟随。\n5–10秒：狐狸停下回望，暖阳穿过树梢，镜头缓缓推近。',
  shots: []
};

test('assistant rejects remote endpoints, cloud models and invalid creative input before sending', async t => {
  for (const endpoint of ['https://127.0.0.1:11434', 'http://example.com', 'http://127.0.0.1.evil.test',
    'http://user:password@localhost', 'http://localhost/path', 'http://localhost?token=1']) {
    assert.throws(() => validateOptions({ endpoint, model: 'qwen3:8b' }), /本机/);
  }
  for (const model of ['qwen3:cloud', 'qwen3-cloud', '', '../bad model']) {
    assert.throws(() => validateOptions({ endpoint: 'http://localhost:11434', model }), /模型/);
  }
  const { options, requests } = await fixture(t);
  for (const input of [{ text: '', kind: 'video' }, { text: 'x'.repeat(4001), kind: 'video' },
    { text: '画一只狐狸', kind: 'audio' }, { text: '改写', kind: 'video', prompt: 'x'.repeat(7001) },
    { text: '改写', kind: 'video', duration: 7 }, { text: '改写', kind: 'video', audio: 'off' }]) {
    await assert.rejects(chat(options, [], input), /字符|提示词|时长|声音/);
  }
  assert.equal(requests.length, 0);
});

test('local assistant preserves multi-turn context, separates image/video and requests CPU-only structured output', async t => {
  const { options, requests } = await fixture(t);
  const history = [{ role: 'user', text: '森林里的狐狸' }, { role: 'assistant', reply }];
  assert.deepEqual(await chat(options, history, { text: '改成黄昏', kind: 'video', prompt: 'Original scene', duration: 10, audio: false }), reply);
  const request = requests.find(item => item.route === '/api/chat').body;
  assert.equal(request.model, 'qwen3:8b');
  assert.equal(request.options.num_gpu, 0);
  assert.equal(request.keep_alive, 0);
  assert.equal(request.stream, true);
  assert.equal(request.think, undefined);
  assert.deepEqual(request.format.required, ['message', 'prompt', 'shots']);
  assert.match(request.messages[0].content, /10 秒.*视频节点/);
  assert.match(request.messages[0].content, /完整分镜脚本/);
  assert.match(request.messages[0].content, /不要添加对白、音效或音乐/);
  assert.match(request.messages[0].content, /不要提供双语版本或翻译/);
  assert.match(request.messages[0].content, /prompt 必须包含完整结果/);
  assert.match(request.messages[0].content, /Original scene/);
  assert.equal(request.messages[1].content, history[0].text);
  assert.equal(request.messages[2].content, JSON.stringify(reply));
  assert.equal(request.messages.at(-1).content, '改成黄昏');
  await chat(options, [], { text: '改成静态插画', kind: 'image' });
  const imageSystem = requests.at(-1).body.messages[0].content;
  assert.match(imageSystem, /单张图片，无动作过程和音频/);
  assert.match(imageSystem, /不要编写时间轴或视频分镜/);
  assert.match(imageSystem, /不要提供双语版本或翻译/);
  assert.doesNotMatch(imageSystem, /完整分镜脚本/);
  await chat(options, [], { text: '增加环境声', kind: 'video', duration: 5, audio: true });
  assert.match(requests.at(-1).body.messages[0].content, /5 秒.*视频节点[\s\S]*当前选择有声/);
});

test('split UTF-8 responses retain Chinese text', async t => {
  const { options } = await fixture(t, (req, res) => {
    if (req.url !== '/api/chat') return false;
    const bytes = Buffer.from(JSON.stringify({ message: { content: JSON.stringify(reply) }, done: true }) + '\n');
    const offset = bytes.indexOf(Buffer.from('雨')) + 1;
    res.write(bytes.subarray(0, offset));
    setTimeout(() => res.end(bytes.subarray(offset)), 10);
    return true;
  });
  assert.deepEqual(await chat(options, [], { text: '森林', kind: 'video' }), reply);
});

test('unavailable models, cloud aliases and embedding models fail explicitly', async t => {
  for (const [response, expected] of [
    [{ models: [] }, /未安装/],
    [{ models: [{ name: 'qwen3:8b', remote_host: 'https://ollama.com' }] }, /云服务/]
  ]) {
    const { options } = await fixture(t, (req, res) => {
      if (req.url !== '/api/tags') return false;
      res.end(JSON.stringify(response));
      return true;
    });
    await assert.rejects(check(options), expected);
  }
  for (const response of [{ remote_model: 'cloud-alias' }, { capabilities: ['embedding'] }]) {
    const { options } = await fixture(t, (req, res) => {
      if (req.url !== '/api/show') return false;
      res.end(JSON.stringify(response));
      return true;
    });
    await assert.rejects(check(options), /云服务|聊天/);
  }
});

test('malformed, oversized and failed responses never become usable creative output', async t => {
  for (const [output, code, expected] of [
    ['not json', 200, /JSON/],
    [JSON.stringify({ error: 'model failed' }), 500, /model failed/],
    [JSON.stringify({ message: { content: '{' }, done: true }), 200, /JSON/],
    [JSON.stringify({ message: { content: JSON.stringify({ ...reply, prompt: 'x'.repeat(7001) }) }, done: true }), 200, /7000/],
    [JSON.stringify({ message: { content: JSON.stringify({ ...reply, shots: Array(13).fill(reply.shots[0]) }) }, done: true }), 200, /12/],
    ['x'.repeat(262145), 200, /过大/]
  ]) {
    const { options } = await fixture(t, (req, res) => {
      if (req.url !== '/api/chat') return false;
      res.statusCode = code;
      res.end(output);
      return true;
    });

    await assert.rejects(chat(options, [], { text: '森林', kind: 'video' }), expected);
  }
});

test('thinking and answer streams preserve split UTF-8 and frame boundaries without mixing channels', async t => {
  const progress = [];
  const { options, requests } = await fixture(t, (req, res) => {
    if (req.url === '/api/show') {
      res.end(JSON.stringify({ capabilities: ['completion', 'thinking'] }));
      return true;
    }
    if (req.url !== '/api/chat') return false;
    const answer = JSON.stringify(reply);
    const frames = [
      { message: { thinking: '先考虑构图，' }, done: false },
      { message: { thinking: '再规划动作。' }, done: false },
      { message: { content: answer.slice(0, 40) }, done: false },
      { message: { content: answer.slice(40) }, done: true }
    ];
    const bytes = Buffer.from(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
    const offset = bytes.indexOf(Buffer.from('考')) + 1;
    res.write(bytes.subarray(0, offset));
    setTimeout(() => res.end(bytes.subarray(offset)), 10);
    return true;
  });
  assert.deepEqual(await chat(options, [], { text: '森林', kind: 'video' }, value => progress.push(value)),
    { ...reply, thinking: '先考虑构图，再规划动作。' });
  assert.deepEqual(progress, [
    { phase: 'thinking', text: '先考虑构图，' }, { phase: 'thinking', text: '再规划动作。' }, { phase: 'answering' }
  ]);
  assert.equal(requests.at(-1).body.think, true);
});

test('premature, failed and truncated streams never return successful partial replies', async t => {
  for (const [frames, expected] of [
    [[{ message: { content: JSON.stringify(reply) }, done: false }], /提前结束/],
    [[{ message: { thinking: '规划中' }, done: false }, { error: 'stream failed' }], /stream failed/],
    [[{ message: { content: JSON.stringify(reply) }, done: true, done_reason: 'length' }], /输出上限/],
    [[{ message: { content: [] }, done: true }], /格式无效/],
    [[{ message: { thinking: 'x'.repeat(65537) }, done: false }], /内容过长/],
    [[{ message: { content: JSON.stringify(reply) }, done: true }, { message: { content: 'extra' }, done: true }], /完成标记/]
  ]) {
    const { options } = await fixture(t, (req, res) => {
      if (req.url !== '/api/chat') return false;
      res.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
      return true;
    });
    await assert.rejects(chat(options, [], { text: '森林', kind: 'video' }), expected);
  }
});

test('redirects are not followed and long chat context is bounded', async t => {
  const { options } = await fixture(t, (req, res) => {
    if (req.url !== '/api/tags') return false;
    res.writeHead(302, { Location: 'https://example.com/' });
    res.end();
    return true;
  });
  await assert.rejects(check(options), /无法连接/);
  const local = await fixture(t);
  await chat(local.options, Array(24).fill({ role: 'user', text: 'x'.repeat(4000) }), { text: '狐狸', kind: 'video' });
  assert.equal(local.requests.at(-1).body.messages.length, 8);
});
