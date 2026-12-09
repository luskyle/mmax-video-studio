'use strict';

const fs = require('node:fs');

class CopilotAssistant {
  constructor(directory, createClient = directory => {
    const { CopilotClient, RuntimeConnection } = require('@microsoft/copilot-sdk');
    return new CopilotClient({
      mode: 'empty',
      runtime: RuntimeConnection.forInProcess({ baseDirectory: directory }),
      github: { useLoggedInUser: true }
    });
  }) {
    this.directory = directory;
    this.createClient = createClient;
    this.starting = null;
    this.login = null;
  }

  async client() {
    if (!this.starting) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.starting = (async () => {
        const client = this.createClient(this.directory);
        try { await client.start(); }
        catch (error) {
          const errors = await client.stop();
          if (errors.length) throw new AggregateError([error, ...errors], 'Copilot 运行时启动及清理失败。');
          throw error;
        }
        return client;
      })();
    }
    try { return await this.starting; }
    catch (error) { this.starting = null; throw error; }
  }

  sessionOptions() {
    return {
      clientName: 'mmax-video-studio',
      workingDirectory: this.directory,
      enableConfigDiscovery: false,
      tools: { availableTools: [] },
      instructions: { skipCustomInstructions: true },
      git: { enableHostGitOperations: false },
      permissions: { onRequest: () => ({ kind: 'denied-by-rules', rules: [] }) },
      state: { infiniteSessions: { enabled: false }, memory: { enabled: false },
        enableCrossSessionStore: false, skipEmbeddingRetrieval: true, embeddingCacheStorage: 'in-memory' }
    };
  }

  async status() {
    const client = await this.client();
    const auth = await client.getAuthStatus();
    return { authenticated: auth.isAuthenticated, login: auth.login || '',
      pending: this.login ? { userCode: this.login.userCode, verificationUri: this.login.verificationUri,
        expiresAt: this.login.expiresAt } : null };
  }

  async models() {
    const status = await this.status();
    if (!status.authenticated) throw new Error('请先登录 GitHub Copilot，再读取模型；账号需有相应 Copilot 权益及可用额度。');
    const models = await (await this.client()).listModels();
    const available = models.filter(model => !model.policy || model.policy.state !== 'disabled')
      .map(model => ({ id: model.id, name: model.name || model.id }));
    if (!available.length) throw new Error('Copilot 账号没有可用模型，请检查订阅、额度与组织策略。');
    return { ...status, models: available };
  }

  async check(options) {
    const result = await this.models();
    if (options.model !== 'auto' && !result.models.some(model => model.id === options.model)) {
      throw new Error(`Copilot 账号无权使用模型 ${options.model}，请读取模型列表后重新选择。`);
    }
    return { ...options, ...result };
  }

  async beginLogin() {
    if (this.login) throw new Error('已有 Copilot 登录正在进行，请先完成或取消。');
    const client = await this.client();
    const session = await client.createSession(this.sessionOptions());
    try {
      const { flowId, step } = await session.rpc.accounts.login.begin({ kind: 'gitHub', method: 'device-code' });
      this.login = { session, flowId };
      if (step.kind !== 'device-code') throw new Error('Copilot 未返回设备授权码，请取消后重试。');
      const url = new URL(step.verificationUri);
      if (url.origin !== 'https://github.com' || url.username || url.password) {
        throw new Error('Copilot 返回了非 GitHub 的授权地址，已拒绝打开。');
      }
      Object.assign(this.login, { userCode: step.userCode, verificationUri: url.href,
        expiresAt: Date.now() + step.expiresIn * 1000 });
      return this.status();
    } catch (error) {
      if (this.login) await this.cancelLogin();
      else await client.deleteSession(session.sessionId);
      throw error;
    }
  }

  async finishLogin() {
    const pending = this.login;
    if (!pending) throw new Error('没有待完成的 Copilot 登录，请先获取授权码。');
    if (pending.advancing) throw new Error('正在等待 GitHub 授权，请勿重复提交。');
    pending.advancing = true;
    let completed = false;
    try {
      const step = await pending.session.rpc.accounts.login.advance({ flowId: pending.flowId });
      if (this.login !== pending) throw new Error('Copilot 登录已取消。');
      if (step.kind !== 'completed' || step.result.status !== 'completed') {
        if (step.kind === 'completed' && step.result.status === 'needs-plaintext-consent') {
          throw new Error('系统安全钥匙环不可用，Copilot 要求明文保存凭据；应用已拒绝。请启用系统钥匙环后重试。');
        }
        throw new Error(step.kind === 'error' ? step.message : 'Copilot 授权未完成，请取消后重新登录。');
      }
      completed = true;
    } finally {
      if (this.login === pending) {
        if (completed) {
          this.login = null;
          await (await this.client()).deleteSession(pending.session.sessionId);
        } else await this.cancelLogin();
      }
    }
    const result = await this.status();
    if (!result.authenticated) throw new Error('Copilot 授权已结束，但没有可用登录状态，请重新检查。');
    return result;
  }

  async cancelLogin() {
    const pending = this.login;
    if (!pending) return;
    this.login = null;
    const client = await this.client();
    try { await pending.session.rpc.accounts.login.cancel({ flowId: pending.flowId }); }
    finally { await client.deleteSession(pending.session.sessionId); }
  }

  async chat(options, messages, schema, onProgress) {
    await this.check(options);
    const client = await this.client();
    const session = await client.createSession({
      ...this.sessionOptions(), model: options.model,
      systemMessage: { mode: 'replace', content: messages[0].content },
      events: { streaming: true }
    });
    let thinking = '';
    let answering = false;
    let length = 0;
    let rejectStream;
    const streamFailure = new Promise((_resolve, reject) => { rejectStream = reject; });
    let streamFailed = false;
    const unsubscribe = session.on(event => {
      if (event.agentId || streamFailed) return;
      if (!['assistant.reasoning_delta', 'assistant.message_delta'].includes(event.type)) return;
      const text = event.data.deltaContent;
      if (typeof text !== 'string' || (length += text.length) > 65536) {
        streamFailed = true;
        rejectStream(new Error('Copilot 回复格式无效或内容过长，请缩短请求。'));
        return;
      }
      if (event.type === 'assistant.reasoning_delta') {
        thinking += text;
        onProgress({ phase: 'thinking', text });
      } else if (text && !answering) {
        answering = true;
        onProgress({ phase: 'answering' });
      }
    });
    try {
      const response = await Promise.race([streamFailure, session.sendAndWait({
        prompt: JSON.stringify({ conversation: messages.slice(1) }),
        responseSchema: schema
      }, 300000)]);
      const content = response?.data.content;
      if (typeof content !== 'string' || !content.trim()) throw new Error('Copilot 未返回完整回复，请重试。');
      if (content.length + thinking.length > 65536) throw new Error('Copilot 回复内容过长，请缩短请求。');
      return { content, thinking };
    } catch (error) {
      try { await session.abort(); }
      catch (abortError) { throw new AggregateError([error, abortError], 'Copilot 请求失败，且未能正常终止，请重新启动应用。'); }
      throw error;
    } finally {
      unsubscribe();
      await client.deleteSession(session.sessionId);
    }
  }

  async stop() {
    if (!this.starting) return;
    try { await this.cancelLogin(); }
    finally {
      const client = await this.client();
      this.starting = null;
      const errors = await client.stop();
      if (errors.length) throw new AggregateError(errors, 'Copilot 运行时未能正常退出。');
    }
  }
}

module.exports = { CopilotAssistant };
