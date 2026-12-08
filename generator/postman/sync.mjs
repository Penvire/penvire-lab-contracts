// Pushes bundled OpenAPI specs (every service spec + the merged public API) into a Postman
// workspace, configuring OAuth 2.0 Authorization Code + PKCE (S256) auth and updating existing
// collections in place by name so releases never create duplicates.
//
// Expects `node generator/public-api/build.mjs <released|head>` to have produced:
//   build/public-api/services/<service>.yaml
//   build/public-api/public-api.yaml
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

export function collectSpecs(buildDir = path.resolve('build/public-api')) {
  const specs = [];
  const servicesDir = path.join(buildDir, 'services');
  if (fs.existsSync(servicesDir)) {
    for (const file of fs.readdirSync(servicesDir).filter((f) => f.endsWith('.yaml')).sort()) {
      specs.push({ label: `service:${path.basename(file, '.yaml')}`, file: path.join(servicesDir, file) });
    }
  }
  const publicApiFile = path.join(buildDir, 'public-api.yaml');
  if (fs.existsSync(publicApiFile)) {
    specs.push({ label: 'public-api', file: publicApiFile });
  }
  return specs;
}

const ENTITY_ID_KEYS = new Set(['id', 'uid']);
const INFO_METADATA_KEYS = new Set(['_postman_id', 'uid', 'createdAt', 'updatedAt', 'lastUpdatedBy']);
const ID_ONLY_KEYS = new Set(['id']);

function omitKeys(obj, keys) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!keys.has(key)) result[key] = value;
  }
  return result;
}

function stripEventIds(events) {
  return events.map((event) => {
    const cleaned = omitKeys(event, ID_ONLY_KEYS);
    if (cleaned.script && typeof cleaned.script === 'object') {
      cleaned.script = omitKeys(cleaned.script, ID_ONLY_KEYS);
    }
    return cleaned;
  });
}

function stripItemIds(items) {
  return items.map((item) => {
    const cleaned = omitKeys(item, ENTITY_ID_KEYS);
    if (Array.isArray(cleaned.item)) {
      cleaned.item = stripItemIds(cleaned.item);
    }
    if (Array.isArray(cleaned.response)) {
      cleaned.response = cleaned.response.map((res) => omitKeys(res, ENTITY_ID_KEYS));
    }
    if (Array.isArray(cleaned.event)) {
      cleaned.event = stripEventIds(cleaned.event);
    }
    return cleaned;
  });
}

export function stripEntityIds(collection) {
  const cleaned = omitKeys(collection, ENTITY_ID_KEYS);
  if (cleaned.info && typeof cleaned.info === 'object') {
    cleaned.info = omitKeys(cleaned.info, INFO_METADATA_KEYS);
  }
  if (Array.isArray(cleaned.item)) {
    cleaned.item = stripItemIds(cleaned.item);
  }
  if (Array.isArray(cleaned.event)) {
    cleaned.event = stripEventIds(cleaned.event);
  }
  if (Array.isArray(cleaned.variable)) {
    cleaned.variable = cleaned.variable.map((v) => omitKeys(v, ID_ONLY_KEYS));
  }
  return cleaned;
}

export function configureCollection(collection, { label, authConfig }) {
  const isIdentity = label === 'service:identity';
  const authHostVar = isIdentity ? '{{baseUrl}}' : '{{authBaseUrl}}';

  const variables = Array.isArray(collection.variable) ? collection.variable.map((v) => ({ ...v })) : [];
  const setVariable = (key, value, { replaceOnlyIfRelative = false } = {}) => {
    const existing = variables.find((v) => v.key === key);
    if (existing) {
      if (!replaceOnlyIfRelative || !existing.value || existing.value === '/') {
        existing.value = value;
      }
      return;
    }
    variables.push({ key, value, type: 'string' });
  };

  if (isIdentity) {
    setVariable('baseUrl', authConfig.identityBaseUrl, { replaceOnlyIfRelative: true });
  } else {
    if (label === 'public-api' && authConfig.publicApiBaseUrl) {
      setVariable('baseUrl', authConfig.publicApiBaseUrl);
    }
    setVariable('authBaseUrl', authConfig.identityBaseUrl);
  }
  setVariable('clientId', authConfig.clientId);
  setVariable('redirectUri', authConfig.redirectUri);

  return {
    ...collection,
    variable: variables,
    auth: {
      type: 'oauth2',
      oauth2: [
        { key: 'grant_type', value: 'authorization_code_with_pkce', type: 'string' },
        { key: 'authUrl', value: `${authHostVar}/authorize`, type: 'string' },
        { key: 'accessTokenUrl', value: `${authHostVar}/token`, type: 'string' },
        { key: 'redirect_uri', value: '{{redirectUri}}', type: 'string' },
        { key: 'useBrowser', value: true, type: 'boolean' },
        { key: 'clientId', value: '{{clientId}}', type: 'string' },
        { key: 'clientSecret', value: '', type: 'string' },
        { key: 'challengeAlgorithm', value: 'S256', type: 'string' },
        { key: 'scope', value: 'openid', type: 'string' },
        { key: 'state', value: 'postman-state', type: 'string' },
        { key: 'client_authentication', value: 'body', type: 'string' },
        { key: 'tokenName', value: 'Penvire Lab Token', type: 'string' },
        { key: 'addTokenTo', value: 'header', type: 'string' },
      ],
    },
  };
}

export function createPostmanClient({ apiKey, workspaceId, baseUrl, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('POSTMAN_API_KEY is required');
  if (!workspaceId) throw new Error('POSTMAN_WORKSPACE_ID is required');
  if (!baseUrl) throw new Error('POSTMAN_API_URL is required');

  async function request(method, pathname, body) {
    const url = new URL(pathname, baseUrl);
    const headers = { 'X-Api-Key': apiKey };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!response.ok) {
      throw new Error(`Postman API ${method} ${url.pathname} failed (${response.status}): ${text}`);
    }
    return parsed;
  }

  return {
    async listCollections() {
      const data = await request('GET', `/collections?workspace=${encodeURIComponent(workspaceId)}`);
      return data.collections ?? [];
    },
    async importOpenApi(document) {
      const data = await request('POST', `/import/openapi?workspace=${encodeURIComponent(workspaceId)}`, {
        type: 'json',
        input: document,
        options: {
          folderStrategy: 'Tags',
          includeAuthInfoInExample: false,
        },
      });
      const created = data.collections?.[0];
      if (!created?.uid) {
        throw new Error(`Postman OpenAPI import returned no collection UID: ${JSON.stringify(data)}`);
      }
      return created;
    },
    async getCollection(uid) {
      const data = await request('GET', `/collections/${encodeURIComponent(uid)}`);
      if (!data.collection) {
        throw new Error(`Postman GET collection ${uid} returned no collection payload`);
      }
      return data.collection;
    },
    async replaceCollection(uid, collection) {
      await request('PUT', `/collections/${encodeURIComponent(uid)}`, { collection });
    },
    async deleteCollection(uid) {
      await request('DELETE', `/collections/${encodeURIComponent(uid)}`);
    },
  };
}

export async function syncSpecsToPostman({ specs, client, authConfig, log = console.log }) {
  const existing = await client.listCollections();
  const byName = new Map();
  for (const col of existing) {
    if (col.name && col.uid && !byName.has(col.name)) {
      byName.set(col.name, col.uid);
    }
  }

  const results = [];
  for (const { label, file } of specs) {
    const document = YAML.parse(fs.readFileSync(file, 'utf8'));
    const version = document?.info?.version ?? 'unknown';
    const imported = await client.importOpenApi(document);
    const existingUid = byName.get(imported.name);

    if (existingUid && existingUid !== imported.uid) {
      try {
        const fullCollection = stripEntityIds(await client.getCollection(imported.uid));
        const configured = authConfig
          ? configureCollection(fullCollection, { label, authConfig })
          : fullCollection;
        await client.replaceCollection(existingUid, configured);
      } finally {
        await client.deleteCollection(imported.uid);
      }
      log(`${label} (${version}) -> updated "${imported.name}" (${existingUid})`);
      results.push({ label, name: imported.name, uid: existingUid, action: 'updated' });
    } else {
      if (authConfig) {
        const fullCollection = stripEntityIds(await client.getCollection(imported.uid));
        const configured = configureCollection(fullCollection, { label, authConfig });
        await client.replaceCollection(imported.uid, configured);
      }
      byName.set(imported.name, imported.uid);
      log(`${label} (${version}) -> created "${imported.name}" (${imported.uid})`);
      results.push({ label, name: imported.name, uid: imported.uid, action: 'created' });
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const buildDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('build/public-api');
  const specs = collectSpecs(buildDir);
  if (specs.length === 0) {
    throw new Error(`No bundled OpenAPI specs found in ${buildDir}; run build.mjs first`);
  }
  const client = createPostmanClient({
    apiKey: process.env.POSTMAN_API_KEY,
    workspaceId: process.env.POSTMAN_WORKSPACE_ID,
    baseUrl: process.env.POSTMAN_API_URL,
  });
  const authConfig =
    process.env.POSTMAN_IDENTITY_BASE_URL && process.env.POSTMAN_CLIENT_ID && process.env.POSTMAN_REDIRECT_URI
      ? {
          identityBaseUrl: process.env.POSTMAN_IDENTITY_BASE_URL,
          publicApiBaseUrl: process.env.POSTMAN_PUBLIC_API_BASE_URL,
          clientId: process.env.POSTMAN_CLIENT_ID,
          redirectUri: process.env.POSTMAN_REDIRECT_URI,
        }
      : undefined;
  await syncSpecsToPostman({ specs, client, authConfig });
}
