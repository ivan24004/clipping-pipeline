import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NICHES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'niches');

export const DEFAULT_VIRAL_TARGET = { views: 100_000, likes: 20_000, shares: 20_000 };

export function normalizeNiche(raw) {
  for (const key of ['id', 'name', 'audience']) {
    if (!raw?.[key] || typeof raw[key] !== 'string') throw new Error(`Niche config is missing "${key}"`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw.id)) {
    throw new Error('Niche "id" may only contain letters, digits, "-" and "_"');
  }
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  return {
    id: raw.id,
    name: raw.name,
    audience: raw.audience,
    tone: raw.tone || 'Relatable and entertaining',
    themes: list(raw.themes),
    clipSources: list(raw.clipSources),
    avoid: list(raw.avoid),
    viralTarget: { ...DEFAULT_VIRAL_TARGET, ...(raw.viralTarget || {}) },
  };
}

// Accepts a built-in niche id (src/agents/niches/<id>.json) or a path to a JSON file.
export function loadNiche(idOrPath) {
  const file = idOrPath.endsWith('.json') ? path.resolve(idOrPath) : path.join(NICHES_DIR, `${idOrPath}.json`);
  if (!fs.existsSync(file)) {
    const available = fs.readdirSync(NICHES_DIR).map((f) => f.replace(/\.json$/, '')).join(', ');
    throw new Error(`Unknown niche "${idOrPath}". Built-in niches: ${available}. Or pass a path to a .json file.`);
  }
  return normalizeNiche(JSON.parse(fs.readFileSync(file, 'utf8')));
}
