// M5 纯逻辑单测: 设置项分层 / content pattern / 企业策略导出格式 / 白名单路径
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { layerOf, sampleUrl, exportPolicies } from './browser-settings.mjs';
import { allowedPath } from './system.mjs';

test('layerOf 按前缀分层, 不认识的返回 null', () => {
  assert.equal(layerOf('proxy'), 'api');
  assert.equal(layerOf('privacy.services.passwordSavingEnabled'), 'api');
  assert.equal(layerOf('content.notifications'), 'api');
  assert.equal(layerOf('font.defaultFontSize'), 'api');
  assert.equal(layerOf('pref.browser.show_home_button'), 'pref');
  assert.equal(layerOf('policy.HomepageLocation'), 'policy');
  for (const k of ['policy.lower', 'policy.A-b', 'privacy.x', 'pref.', 'whatever', '']) assert.equal(layerOf(k), null, k);
});

test('sampleUrl 从 pattern 还原可查询的 URL', () => {
  assert.equal(sampleUrl('https://example.com/*'), 'https://example.com/');
  assert.equal(sampleUrl('https://*.example.com/*'), 'https://example.com/');
  assert.equal(sampleUrl('http://127.0.0.1:8080/*'), 'http://127.0.0.1:8080/');
  assert.equal(sampleUrl('https://example.com:*/*'), 'https://example.com/');
  for (const p of ['<all_urls>', '*://example.com/*', 'example.com', undefined]) assert.equal(sampleUrl(p), null, String(p));
});

const POL = { HomepageLocation: 'https://example.com/?a=1&b=<2>', PasswordManagerEnabled: false, DefaultPopupsSetting: 2, URLBlocklist: ['example.org', 'javascript://*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } } };

test('导出的 plist / mobileconfig 过 plutil 校验, 读回与原值一致', { skip: process.platform !== 'darwin' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pol-'));
  const files = exportPolicies(POL);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  for (const f of ['com.google.Chrome.plist', 'browser-mesh-chrome.mobileconfig']) execFileSync('/usr/bin/plutil', ['-lint', path.join(dir, f)]);
  const back = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(dir, 'com.google.Chrome.plist')], { encoding: 'utf8' }));
  assert.deepEqual(back, POL);
  const mc = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(dir, 'browser-mesh-chrome.mobileconfig')], { encoding: 'utf8' }));
  assert.equal(mc.PayloadType, 'Configuration');
  const p = mc.PayloadContent[0];
  assert.equal(p.PayloadType, 'com.google.Chrome');
  for (const [k, v] of Object.entries(POL)) assert.deepEqual(p[k], v, k);
  assert.notEqual(mc.PayloadUUID, p.PayloadUUID);
  fs.rmSync(dir, { recursive: true });
});

test('Windows .reg / Linux json 格式', () => {
  const f = exportPolicies(POL);
  const reg = f['chrome-policy.reg'];
  assert.ok(reg.startsWith('Windows Registry Editor Version 5.00\r\n'));
  assert.match(reg, /\[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome\]/);
  assert.match(reg, /"PasswordManagerEnabled"=dword:00000000/);
  assert.match(reg, /"DefaultPopupsSetting"=dword:00000002/);
  assert.match(reg, /"HomepageLocation"="https:\/\/example.com\/\?a=1&b=<2>"/);
  assert.match(reg, /\[-HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome\\URLBlocklist\]\r\n\[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome\\URLBlocklist\]\r\n"1"="example.org"\r\n"2"="javascript:\/\/\*"/);
  assert.match(reg, /"ExtensionSettings"="\{\\"\*\\":\{\\"installation_mode\\":\\"blocked\\"\}\}"/);
  assert.deepEqual(JSON.parse(f['browser-mesh.json']), POL);
  assert.match(f['APPLY.txt'], /没有写入系统/);
  assert.throws(() => exportPolicies({ X: null }), /null/);
});

test('allowedPath: 默认全拒 / 白名单内放行 / .. 与符号链接逃逸被拒', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sys-')));
  const ok = path.join(root, 'ok'); const out = path.join(root, 'out');
  fs.mkdirSync(ok); fs.mkdirSync(out);
  fs.writeFileSync(path.join(ok, 'a.txt'), 'a'); fs.writeFileSync(path.join(out, 'secret.txt'), 's');
  fs.symlinkSync(path.join(out, 'secret.txt'), path.join(ok, 'link.txt'));
  fs.symlinkSync(out, path.join(ok, 'dirlink'), 'dir');
  assert.throws(() => allowedPath(path.join(ok, 'a.txt'), []), /全部拒绝/);
  assert.equal(allowedPath(path.join(ok, 'a.txt'), [ok]), path.join(ok, 'a.txt'));
  assert.throws(() => allowedPath('ok/a.txt', [ok]), /绝对路径/);
  assert.throws(() => allowedPath(path.join(ok, '..', 'out', 'secret.txt'), [ok]), /不在开放目录/);
  assert.throws(() => allowedPath(path.join(ok, 'link.txt'), [ok]), /不在开放目录/);
  assert.throws(() => allowedPath(path.join(ok, 'dirlink', 'new.txt'), [ok], true), /不在开放目录/);
  assert.throws(() => allowedPath(path.join(ok, 'link.txt'), [ok], true), /符号链接/);
  assert.equal(allowedPath(path.join(ok, 'new.txt'), [ok], true), path.join(ok, 'new.txt'));
  fs.mkdirSync(path.join(root, 'ok-evil'));
  assert.throws(() => allowedPath(path.join(root, 'ok-evil', 'x'), [ok], true), /不在开放目录/); // 前缀相同的兄弟目录
  fs.rmSync(root, { recursive: true });
});
