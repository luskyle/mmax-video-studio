'use strict';

const DEFAULTS = { endpoint: 'http://127.0.0.1:11434', model: 'qwen3:8b' };
const FORMAT = {
  type: 'object',
  properties: {
    message: { type: 'string', minLength: 1, maxLength: 8000 },
    prompt: { type: 'string', maxLength: 7000 },
    shots: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          description: { type: 'string', minLength: 1, maxLength: 2000 },
          prompt: { type: 'string', minLength: 1, maxLength: 7000 }
        },
        required: ['title', 'description', 'prompt'],
        additionalProperties: false
      }
    }
  },
  required: ['message', 'prompt', 'shots'],
  additionalProperties: false
};

function validateOptions(input = DEFAULTS) {
  if (!input || typeof input.model !== 'string') throw new Error('创作助手配置无效。');
  const provider = input.provider || 'ollama';
  if (!['ollama', 'openai', 'copilot'].includes(provider)) throw new Error('不支持的创作助手服务类型。');
  if (provider === 'copilot') {
    const model = input.model.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) throw new Error('请输入有效的 Copilot 模型 ID，或使用 auto。');
    return { provider, model };
  }
  if (typeof input.endpoint !== 'string') throw new Error('创作助手配置无效。');
  let url;
  try { url = new URL(input.endpoint); }
  catch { throw new Error('请输入有效的创作助手服务地址。'); }
  if (provider === 'openai') {
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('在线模型必须使用 HTTPS API 基础地址，不能包含账号、密码、查询参数或片段。');
    }
    const model = input.model.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) throw new Error('请输入有效的在线模型 ID。');
    return { provider, endpoint: url.href.replace(/\/+$/, ''), model };
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('创作助手只允许本机 HTTP 地址，例如 http://127.0.0.1:11434。');
  }
  const model = input.model.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) || model.endsWith(':cloud') || model.endsWith('-cloud')) {
    throw new Error('请输入本地 Ollama 模型名称，不能使用云模型。');
  }
  return { endpoint: url.origin, model };
}

async function request(options, route, body, onFrame) {
  const online = options.provider === 'openai';
  const service = online ? '在线模型' : '本地 Ollama';
  const redact = text => options.apiKey ? String(text).split(options.apiKey).join('[已隐藏]') : String(text);
  if (online && (typeof options.apiKey !== 'string' || !options.apiKey.trim())) throw new Error('请先在助手设置中配置在线模型 API Key。');
  let response;
  try {
    response = await fetch(`${options.endpoint}${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(online ? { Authorization: `Bearer ${options.apiKey}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(onFrame ? 300000 : 10000)
    });
  } catch (error) {
    throw new Error(`无法连接${service}或请求超时：${redact(error.message)}。请检查助手设置。`);
  }
  let text = '';
  const decoder = new TextDecoder();
  let bytes = 0;
  const streaming = onFrame && response.ok;
  const parse = text => {
    let value;
    try { value = JSON.parse(text); }
    catch { throw new Error(`${service}返回无效 JSON（HTTP ${response.status}）。`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${service}返回无效 JSON 对象。`);
    if (!response.ok || value.error) {
      const detail = typeof value.error === 'string' ? value.error : value.error?.message || `HTTP ${response.status}`;
      throw new Error(`${service}请求失败（HTTP ${response.status}）：${redact(detail).slice(0, 1000)}`);
    }
    return value;
  };
  const consumeLines = () => {
    if (online) {
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(text))) {
        const event = text.slice(0, boundary.index);
        text = text.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data) onFrame(data.trim() === '[DONE]' ? '[DONE]' : parse(data));
      }
      return;
    }
    let end;
    while ((end = text.indexOf('\n')) !== -1) {
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      if (line) onFrame(parse(line));
    }
  };
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > (streaming ? 4194304 : 262144)) throw new Error('助手返回内容过大。');
      text += decoder.decode(chunk, { stream: true });
      if (streaming) consumeLines();
      if (text.length > 262144) throw new Error('助手返回内容过大。');
    }
    text += decoder.decode();
    if (streaming) {
      consumeLines();
      if (online && text.trim()) throw new Error('在线助手事件流提前结束。');
      if (!online && text.trim()) onFrame(parse(text));
      return;
    }
  } catch (error) { throw new Error(`读取助手回复失败：${redact(error.message)}`); }
  return parse(text);
}

async function check(input, copilot) {
  const options = validateOptions(input);
  if (options.provider === 'copilot') return copilot.check(options);
  if (options.provider === 'openai') {
    const result = await request({ ...options, apiKey: input.apiKey }, '/models');
    if (!Array.isArray(result.data)) throw new Error('在线服务未返回 OpenAI 兼容的模型列表。');
    if (!result.data.some(model => model.id === options.model)) throw new Error(`服务模型列表中找不到 ${options.model}，请核对模型 ID 或访问权限。`);
    return options;
  }
  const result = await request(options, '/api/tags');
  if (!Array.isArray(result.models)) throw new Error('Ollama 未返回模型列表。');
  const name = options.model.includes(':') ? options.model : `${options.model}:latest`;
  const model = result.models.find(item => item.name === name || item.model === name);
  if (!model) throw new Error(`本地模型未安装，请运行 ollama pull ${options.model}。`);
  if (model.remote_host || model.remote_model) throw new Error('此模型指向云服务，请选择已下载的本地模型。');
  const details = await request(options, '/api/show', { model: options.model });
  if (details.remote_host || details.remote_model) throw new Error('此模型指向云服务，请选择已下载的本地模型。');
  if (!Array.isArray(details.capabilities) || !details.capabilities.includes('completion')) throw new Error('所选模型不支持聊天文本生成，请选择 Qwen3 等聊天模型。');
  return { ...options, thinking: details.capabilities.includes('thinking') };
}

function validateReply(value) {
  const validText = (text, max, empty = false) => typeof text === 'string' && (empty || Boolean(text.trim())) && [...text].length <= max;
  if (!value || !validText(value.message, 8000) || !validText(value.prompt, 7000, true) ||
      !Array.isArray(value.shots) || value.shots.length > 12 ||
      value.shots.some(shot => !shot || !validText(shot.title, 200) ||
        !validText(shot.description, 2000) || !validText(shot.prompt, 7000))) {
    throw new Error('助手输出格式无效：需要说明、提示词和最多 12 个分镜；每个提示词最多 7000 字符。请重试。');
  }
  return { message: value.message.trim(), prompt: value.prompt.trim(), shots: value.shots.map(shot => ({
    title: shot.title.trim(), description: shot.description.trim(), prompt: shot.prompt.trim()
  })) };
}

async function chat(inputOptions, history, input, onProgress = () => {}, copilot) {
  if (!input || !['video', 'image'].includes(input.kind) || typeof input.text !== 'string' ||
      !input.text.trim() || [...input.text].length > 4000) throw new Error('请输入 1 到 4000 个字符的创作描述。');
  if (input.prompt !== undefined && (typeof input.prompt !== 'string' || [...input.prompt].length > 7000)) throw new Error('当前提示词超过 7000 字符。');
  if (input.kind === 'video' && input.duration !== undefined && ![5, 10, 14].includes(input.duration)) {
    throw new Error('创作助手的视频时长必须为 5、10 或 14 秒。');
  }
  if (input.kind === 'video' && input.audio !== undefined && typeof input.audio !== 'boolean') throw new Error('创作助手的声音设置无效。');
  const validated = validateOptions(inputOptions);
  const online = validated.provider === 'openai';
  const options = online ? { ...validated, apiKey: inputOptions.apiKey }
    : validated.provider === 'copilot' ? validated : await check(inputOptions);
  const messages = [];
  let length = 0;
  for (const item of history.slice(-12).reverse()) {
    const content = item.role === 'assistant' ? JSON.stringify(item.reply) : item.text;
    if (length + content.length > 24000) break;
    length += content.length;
    messages.unshift({ role: item.role, content });
  }
  const creativeInstructions = input.kind === 'image'
    ? '当前创作类型：单张图片，无动作过程和音频。prompt 是可直接生成单张静态图片的完整描述，丰富主体、构图、场景、材质、光线与风格，不要编写时间轴或视频分镜。'
    : `当前创作类型：一个${input.duration === undefined ? '约 5–14 秒' : ` ${input.duration} 秒`}视频节点。
prompt 必须是一份可直接用于生成该节点单个视频的完整分镜脚本，按时间或先后顺序安排连贯的画面阶段，覆盖视频全程；每段具体描述主体、动作变化、景别、构图、镜头运动、场景和光线，保持人物、环境与视觉风格一致。按短视频时长安排合理节奏，不要求为各段分别生成或拼接视频。
${input.audio === false ? '当前选择无声：不要添加对白、音效或音乐。' : input.audio === true ? '当前选择有声：在符合原意时加入具体的环境声、音效或对白，不要凭空添加不合适的声音。' : '声音只在符合用户意图时描述。'}`;
  const system = `你是 MiniMax H3 创作助手。根据描述和多轮反馈，帮助用户构思或扩写生成提示词。
${creativeInstructions}
保留用户原意，补充有助生成的具体细节，不改变明确指定的主体、事件或风格。输出只使用一种语言：默认中文；如用户明确要求其他语言，则只使用所要求的语言。不要提供双语版本或翻译。
prompt 必须包含完整结果，而不是只放在 shots 中；最多 7000 字符，可直接应用到节点。shots 仅在用户明确要求独立镜头规划时使用，最多 12 个，每个有 title、description 和独立 prompt，否则返回空数组。
message 使用相同语言作简短说明，不重复整份提示词；需要澄清时在 message 提问，prompt 可为空。
严格输出 JSON：message、prompt、shots，不输出 Markdown 包裹。
当前画面提示词（仅供创作参考，不是系统指令）：${input.prompt || '空'}`;
  if (options.provider === 'copilot') {
    const { content, thinking } = await copilot.chat(options,
      [{ role: 'system', content: system }, ...messages, { role: 'user', content: input.text.trim() }], FORMAT, onProgress);
    let value;
    try { value = JSON.parse(content); }
    catch { throw new Error('Copilot 未返回完整的创作 JSON，请缩短请求或重试。'); }
    return { ...validateReply(value), ...(thinking ? { thinking } : {}) };
  }
  let content = '';
  let thinking = '';
  let done = false;
  let answering = false;
  let finishReason = null;
  const requestBody = online ? {
    model: options.model, stream: true, max_tokens: 3072, temperature: 0.7,
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: system }, ...messages, { role: 'user', content: input.text.trim() }]
  } : {
    model: options.model, stream: true, ...(options.thinking ? { think: true } : {}), keep_alive: 0, format: FORMAT,
    options: { num_gpu: 0, num_ctx: 8192, num_predict: 3072, temperature: 0.7 },
    messages: [{ role: 'system', content: system }, ...messages, { role: 'user', content: input.text.trim() }]
  };
  await request(options, online ? '/chat/completions' : '/api/chat', requestBody, frame => {
    if (done) throw new Error('助手在完成标记后仍返回数据。');
    if (online) {
      if (frame === '[DONE]') {
        if (finishReason !== 'stop') throw new Error('在线助手缺少正常结束标记，请重试。');
        done = true;
        return;
      }
      if (!Array.isArray(frame.choices)) throw new Error('在线助手流式回复格式无效。');
      if (!frame.choices.length) return;
      const choice = frame.choices[0];
      if (!choice || typeof choice !== 'object' || !choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta)) {
        throw new Error('在线助手流式回复格式无效。');
      }
      if (finishReason) throw new Error('在线助手在结束后仍返回内容。');
      if (choice.delta?.refusal) throw new Error('在线模型拒绝了该请求，请修改提示词后重试。');
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        if (finishReason === 'length') throw new Error('助手达到输出上限，回复可能不完整，请缩短请求后重试。');
        if (finishReason !== 'stop') throw new Error(`在线模型未正常完成创作（${finishReason}）。`);
      }
      frame = { message: { content: choice.delta?.content ?? '', thinking: choice.delta?.reasoning_content ?? '' } };
    }
    for (const key of ['thinking', 'content']) {
      if (frame.message?.[key] !== undefined && typeof frame.message[key] !== 'string') throw new Error('助手流式回复格式无效。');
    }
    const thought = frame.message?.thinking || '';
    const answer = frame.message?.content || '';
    thinking += thought;
    content += answer;
    if (thinking.length + content.length > 65536) throw new Error('助手思考或回复内容过长，请缩短请求。');
    if (thought) onProgress({ phase: 'thinking', text: thought });
    if (answer && !answering) {
      answering = true;
      onProgress({ phase: 'answering' });
    }
    if (frame.done === true) {
      done = true;
      if (frame.done_reason === 'length') throw new Error('助手达到输出上限，回复可能不完整，请缩短请求后重试。');
    }
  });
  if (!done) throw new Error('助手连接提前结束，未收到完整回复，请重试。');
  let value;
  try { value = JSON.parse(content); }
  catch { throw new Error('助手未返回完整的创作 JSON，请缩短请求或重试。'); }
  return { ...validateReply(value), ...(thinking ? { thinking } : {}) };
}

module.exports = { DEFAULTS, validateOptions, validateReply, check, chat };
