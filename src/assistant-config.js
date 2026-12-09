'use strict';

const fs = require('node:fs');
const assistant = require('./assistant');

class AssistantConfig {
  constructor(file, storage) {
    this.file = file;
    this.storage = storage;
    this.options = { ...assistant.DEFAULTS };
    this.apiKey = '';
    this.rememberKey = false;
    this.warning = '';
    if (!fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.options = assistant.validateOptions(saved);
    if (saved.encryptedApiKey) {
      if (!this.canRememberKey()) this.warning = '系统钥匙环不可用，请重新输入 API Key；不会使用不安全的明文存储。';
      else {
        try {
          this.apiKey = storage.decryptString(Buffer.from(saved.encryptedApiKey, 'base64'));
          this.rememberKey = true;
        } catch { this.warning = '无法解密已保存的 API Key，请重新输入。'; }
      }
    }
  }

  canRememberKey() {
    return this.storage.isEncryptionAvailable() && this.storage.getSelectedStorageBackend?.() !== 'basic_text';
  }

  publicOptions() {
    return { ...this.options, hasApiKey: Boolean(this.apiKey), rememberKey: this.rememberKey,
      keyStorageAvailable: this.canRememberKey(), warning: this.warning };
  }

  requestOptions() {
    return { ...this.options, ...(this.options.provider === 'openai' ? { apiKey: this.apiKey } : {}) };
  }

  save(input) {
    const options = assistant.validateOptions(input);
    if (['openai', 'copilot'].includes(options.provider) && input.onlineConsent !== true) throw new Error('请先确认在线服务的数据发送与费用说明。');
    if (input.apiKey !== undefined && (typeof input.apiKey !== 'string' || /[^\x21-\x7e]/.test(input.apiKey) || input.apiKey.length > 4096)) {
      throw new Error('API Key 无效，不能包含空格、换行或非 ASCII 字符。');
    }
    const sameEndpoint = options.provider === this.options.provider && options.endpoint === this.options.endpoint;
    const apiKey = options.provider === 'openai' && !input.clearKey ? input.apiKey || (sameEndpoint ? this.apiKey : '') : '';
    if (options.provider === 'openai' && !apiKey && !input.clearKey) throw new Error('请输入在线模型 API Key。');
    if (input.rememberKey && apiKey && !this.canRememberKey()) throw new Error('系统安全钥匙环不可用，无法记住 API Key。请取消勾选，仅在本次运行使用。');
    const encryptedApiKey = input.rememberKey && apiKey ? this.storage.encryptString(apiKey).toString('base64') : undefined;
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ ...options, ...(encryptedApiKey ? { encryptedApiKey } : {}) }, null, 2), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, this.file);
    this.options = options;
    this.apiKey = apiKey;
    this.rememberKey = Boolean(encryptedApiKey);
    this.warning = '';
    return this.publicOptions();
  }
}

module.exports = { AssistantConfig };
