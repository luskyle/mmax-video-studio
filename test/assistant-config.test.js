'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AssistantConfig } = require('../src/assistant-config');

const key = 'fixture-not-a-real-key';
const online = { provider: 'openai', endpoint: 'https://llm.example.test/v1', model: 'creative-model', apiKey: key, onlineConsent: true };

function fixture(t, secure = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-assistant-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'assistant.json');
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => secure ? 'gnome_libsecret' : 'basic_text',
    encryptString: value => { assert.equal(value, key); return Buffer.from('encrypted-fixture'); },
    decryptString: value => { assert.equal(value.toString(), 'encrypted-fixture'); return key; }
  };
  return { file, storage, config: new AssistantConfig(file, storage) };
}

test('online keys remain main-process-only and session-only keys never persist', t => {
  const { config, file, storage } = fixture(t);
  const saved = config.save(online);
  assert.equal(saved.hasApiKey, true);
  assert.equal(saved.rememberKey, false);
  assert.equal(JSON.stringify(saved).includes(key), false);
  assert.equal(config.requestOptions().apiKey, key);
  assert.equal(fs.readFileSync(file, 'utf8').includes(key), false);
  assert.equal(new AssistantConfig(file, storage).publicOptions().hasApiKey, false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('remembered keys use secure storage, survive restart and can be explicitly cleared', t => {
  const { config, file, storage } = fixture(t);
  config.save({ ...online, rememberKey: true });
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(saved.includes(key), false);
  assert.ok(JSON.parse(saved).encryptedApiKey);
  const restored = new AssistantConfig(file, storage);
  assert.equal(restored.requestOptions().apiKey, key);
  assert.equal(restored.publicOptions().rememberKey, true);
  restored.save({ ...online, apiKey: '', rememberKey: true });
  assert.equal(restored.requestOptions().apiKey, key, 'blank input retains only this endpoint key');
  restored.save({ ...online, apiKey: '', clearKey: true });
  assert.equal(restored.publicOptions().hasApiKey, false);
  assert.equal(JSON.parse(fs.readFileSync(file)).encryptedApiKey, undefined);
});

test('insecure keyrings, endpoint changes and missing online consent fail without persisting keys', t => {
  const { config, file } = fixture(t, false);
  assert.equal(config.publicOptions().keyStorageAvailable, false);
  assert.throws(() => config.save({ ...online, onlineConsent: false }), /确认/);
  assert.throws(() => config.save({ ...online, rememberKey: true }), /钥匙环/);
  assert.equal(fs.existsSync(file), false);
  config.save(online);
  assert.throws(() => config.save({ ...online, endpoint: 'https://other.example.test/v1', apiKey: '' }), /API Key/);
  assert.equal(config.requestOptions().endpoint, online.endpoint);
  assert.throws(() => config.save({ ...online, apiKey: 'bad\nkey' }), /无效/);
});

test('legacy Ollama configuration migrates without a key and unavailable decryption is surfaced', t => {
  const { file, storage } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ endpoint: 'http://localhost:11434', model: 'qwen3:8b' }));
  const local = new AssistantConfig(file, storage);
  assert.equal(local.requestOptions().model, 'qwen3:8b');
  assert.equal(local.requestOptions().apiKey, undefined);
  local.save({ ...online, rememberKey: true });
  const insecure = new AssistantConfig(file, { ...storage, getSelectedStorageBackend: () => 'basic_text' });
  assert.equal(insecure.publicOptions().hasApiKey, false);
  assert.match(insecure.publicOptions().warning, /钥匙环/);
  const failed = new AssistantConfig(file, { ...storage, decryptString: () => { throw new Error('fixture'); } });
  assert.equal(failed.publicOptions().hasApiKey, false);
  assert.match(failed.publicOptions().warning, /解密/);
});

test('Copilot requires online consent, never persists API keys, and survives configuration reload', t => {
  const { config, file, storage } = fixture(t);
  config.save(online);
  const copilot = { provider: 'copilot', model: 'auto' };
  assert.throws(() => config.save(copilot), /确认/);
  config.save({ ...copilot, onlineConsent: true, apiKey: key, rememberKey: true });
  assert.deepEqual(config.requestOptions(), copilot);
  assert.equal(config.publicOptions().hasApiKey, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), copilot);
  assert.deepEqual(new AssistantConfig(file, storage).requestOptions(), copilot);
  assert.throws(() => config.save({ ...copilot, model: '../invalid model', onlineConsent: true }), /模型 ID/);
});
