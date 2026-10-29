import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { render } from './gen-tools-doc.mjs';
const template = fs.readFileSync(new URL('./tools-doc.template.md', import.meta.url), 'utf8');
test('checked-in documentation matches the generated schema cells', () => {
  assert.equal(render(template), fs.readFileSync(new URL('../docs/tools.md', import.meta.url), 'utf8'));
});
test('handwritten prose survives', () => {
  const edited = template.replace('## Error codes', 'A handwritten note.\n\n## Error codes');
  const result = render(edited);
  for (const text of ['A handwritten note.', 'USER_TAKEOVER', 'TAB_LOCKED', 'INPUT_NOT_DELIVERED', 'PASSWORD_PROTECTED', "each step's own", 'include_overlay', 'wlroots']) assert.ok(result.includes(text), text);
});
test('schema/template drift fails instead of silently dropping tools', () => {
  assert.throws(() => render(template.replace('{{params:batch}}', 'manual')), /exactly one/);
  assert.throws(() => render(template + '{{scope:batch}}'), /exactly one/);
  assert.throws(() => render(template + '{{scope:not_a_tool}}'), /Unknown tool/);
  assert.throws(() => render(template + '{{typo:batch}}'), /Unresolved/);
});
