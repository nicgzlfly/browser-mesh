// Prose lives in tools-doc.template.md; only schema cells are generated.
// node scripts/gen-tools-doc.mjs [--check]
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TOOLS } from '../packages/daemon/mcp-tools.mjs';
import { TOOL_SCOPES, META_TOOLS } from '../packages/protocol/index.mjs';

const def = z => z?._zod?.def || z?._def;
const optional = z => def(z)?.type === 'optional';
function typeOf(z, { expanded = false, quoted = true } = {}) {
  const d = def(z);
  if (!d) throw new Error('Unsupported schema');
  const opts = { expanded, quoted };
  if (d.type === 'optional') return typeOf(d.innerType, opts);
  if (d.type === 'array') return typeOf(d.element, opts) + '[]';
  if (d.type === 'enum') return Object.values(d.entries).map(v => quoted ? JSON.stringify(v) : v).join(' \\| ');
  if (d.type === 'union') return d.options.map(v => typeOf(v, opts)).join(' \\| ');
  if (d.type === 'object' && expanded) return '{ ' + Object.entries(d.shape).map(([k, v]) => k + (optional(v) ? '?' : '')).join(', ') + ' }';
  return d.type;
}

export function render(template, tools = TOOLS) {
  const counts = new Map();
  const rendered = template.replace(/\{\{(scope|params):([a-z_]+)\}\}/g, (_, kind, name) => {
    if (!Object.hasOwn(tools, name)) throw new Error('Unknown tool in template: ' + name);
    const key = kind + ':' + name;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (kind === 'scope') {
      if (name === 'batch') return "each step's own";
      if (META_TOOLS.includes(name)) return '— (always allowed)';
      if (!TOOL_SCOPES[name]) throw new Error('Missing scope: ' + name);
      return '`' + TOOL_SCOPES[name] + '`';
    }
    return Object.entries(tools[name][1])
      .filter(([k, z]) => !(k === 'tabId' && optional(z)))
      .map(([k, z]) => '`' + k + (optional(z) ? '?' : '') + '`: ' + typeOf(z, {
        expanded: name === 'upload_file' || name === 'batch', quoted: name !== 'browser_ui',
      })).join('<br>') || '—';
  });
  for (const name of Object.keys(tools)) for (const kind of ['scope', 'params']) {
    if (counts.get(kind + ':' + name) !== 1) throw new Error('Need exactly one ' + kind + ':' + name + ' placeholder; update the template for schema changes');
  }
  if (/\{\{.*?\}\}/.test(rendered)) throw new Error('Unresolved template placeholder');
  return rendered;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.slice(2).some(a => a !== '--check')) throw new Error('Usage: gen-tools-doc.mjs [--check]');
  const template = fs.readFileSync(new URL('./tools-doc.template.md', import.meta.url), 'utf8');
  const output = new URL('../docs/tools.md', import.meta.url);
  const md = render(template);
  const before = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null;
  if (process.argv.includes('--check')) {
    if (md !== before) { console.error('docs/tools.md is stale; run npm run gen:tools-doc'); process.exitCode = 1; }
    else console.log('docs/tools.md: zero diff');
  } else if (md === before) console.log('docs/tools.md: zero diff');
  else { fs.writeFileSync(output, md); console.log('docs/tools.md: ' + Object.keys(TOOLS).length + ' tools'); }
}
