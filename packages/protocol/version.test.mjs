// 三处版本号必须一致: package.json / 扩展 manifest / 协议 VERSION(daemon 和扩展握手时互报)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION } from './index.mjs';

test('版本号一致: package.json = manifest.json = protocol VERSION', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const ext = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')).version;
  assert.equal(pkg, VERSION);
  assert.equal(ext, VERSION);
});
