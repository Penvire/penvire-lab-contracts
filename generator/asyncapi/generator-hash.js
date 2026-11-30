// Every <service>-events package records a hash of the code generator in
// asyncapi/<service>/generator.sha256. release-please only releases a component when a commit
// touches its path, so a generator change must update those files to release the packages it
// changes.
import crypto from 'node:crypto';

/** Generator build script, sources and version catalog. */
export const GENERATOR_BUILD_SCRIPT = 'generator/avro/build.gradle.kts';
export const GENERATOR_SOURCES = [GENERATOR_BUILD_SCRIPT, 'generator/avro/src/main'];
export const VERSION_CATALOG = 'gradle/libs.versions.toml';

const CATALOG_SECTIONS = ['versions', 'libraries', 'bundles', 'plugins'];

function normalizeKey(key) {
  return key.replace(/[._]/g, '-');
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (quote === '"' && ch === '\\') {
      escaped = true;
    } else if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseVersionCatalog(toml) {
  const sections = Object.fromEntries(CATALOG_SECTIONS.map((name) => [name, new Map()]));
  let current = null;
  let pendingKey = null;
  let pendingValue = '';

  const flushPending = () => {
    if (!pendingKey) return;
    sections[current].set(normalizeKey(pendingKey), { key: pendingKey, value: pendingValue.trim() });
    pendingKey = null;
    pendingValue = '';
  };

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (pendingKey) {
      pendingValue += ` ${line}`;
      if (!hasUnclosedBracket(pendingValue)) flushPending();
      continue;
    }
    const header = /^\[([a-z]+)\]$/.exec(line);
    if (header) {
      current = CATALOG_SECTIONS.includes(header[1]) ? header[1] : null;
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const value = line.slice(eq + 1).trim();
    if (hasUnclosedBracket(value)) {
      pendingKey = key;
      pendingValue = value;
    } else {
      sections[current].set(normalizeKey(key), { key, value });
    }
  }
  if (pendingKey) throw new Error(`Unclosed catalog entry '${pendingKey}' in ${VERSION_CATALOG}`);
  return sections;
}

function hasUnclosedBracket(value) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      escaped = false;
    } else if (quote === '"' && ch === '\\') {
      escaped = true;
    } else if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    }
  }
  return depth > 0;
}

function referencedCatalogAliases(buildScript) {
  const stripped = buildScript
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const aliases = new Set();
  for (const match of stripped.matchAll(/\blibs\.([A-Za-z0-9_.]+)/g)) {
    aliases.add(match[1]);
  }
  return aliases;
}

/**
 * Extracts only the version catalog entries referenced by `buildScript` (and their `version.ref`
 * targets), so unrelated catalog bumps such as OpenAPI Generator do not invalidate event hashes.
 */
export function catalogSlice(buildScript, catalogToml) {
  const catalog = parseVersionCatalog(catalogToml);
  const selected = Object.fromEntries(CATALOG_SECTIONS.map((name) => [name, new Map()]));

  const pick = (section, alias) => {
    const normalized = normalizeKey(alias);
    const entry = catalog[section].get(normalized);
    if (!entry) {
      throw new Error(`Catalog entry [${section}] '${alias}' referenced by ${GENERATOR_BUILD_SCRIPT} not found in ${VERSION_CATALOG}`);
    }
    selected[section].set(entry.key, entry.value);
    const versionRef = /\bversion\.ref\s*=\s*["']([^"']+)["']/.exec(entry.value)?.[1];
    if (versionRef) pick('versions', versionRef);
    return entry;
  };

  for (const alias of referencedCatalogAliases(buildScript)) {
    if (alias.startsWith('versions.')) {
      pick('versions', alias.slice('versions.'.length));
    } else if (alias.startsWith('plugins.')) {
      pick('plugins', alias.slice('plugins.'.length));
    } else if (alias.startsWith('bundles.')) {
      const bundle = pick('bundles', alias.slice('bundles.'.length));
      for (const member of bundle.value.matchAll(/["']([^"']+)["']/g)) {
        pick('libraries', member[1]);
      }
    } else {
      pick('libraries', alias);
    }
  }

  const lines = [];
  for (const section of CATALOG_SECTIONS) {
    const entries = [...selected[section].entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (entries.length === 0) continue;
    lines.push(`[${section}]`);
    for (const [key, value] of entries) lines.push(`${key} = ${value}`);
  }
  return `${lines.join('\n')}\n`;
}

/** SHA-256 over `[{ path, content }]`, independent of the order they are listed in. */
export function generatorHash(files) {
  const hash = crypto.createHash('sha256');
  for (const { path, content } of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${path}\0${content}\0`);
  }
  return hash.digest('hex');
}

/** Services whose recorded hash is missing or differs from `current`. */
export function staleServices(recorded, current) {
  return Object.entries(recorded)
    .filter(([, hash]) => hash?.trim() !== current)
    .map(([service]) => service);
}
