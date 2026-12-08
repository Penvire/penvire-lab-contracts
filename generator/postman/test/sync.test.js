import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  collectSpecs,
  configureCollection,
  createPostmanClient,
  stripEntityIds,
  syncSpecsToPostman,
} from '../sync.mjs';

const AUTH_CONFIG = {
  identityBaseUrl: 'https://auth.penvire.localhost:8443',
  publicApiBaseUrl: 'https://api.penvire.localhost:8443',
  clientId: 'penvire-postman',
  redirectUri: 'https://oauth.pstmn.io/v1/callback',
};

function makeTempBuildDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'penvire-postman-'));
  fs.mkdirSync(path.join(root, 'services'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'services', 'identity.yaml'),
    'openapi: 3.1.0\ninfo:\n  title: Penvire Lab Identity\n  version: 0.2.1\npaths: {}\n',
  );
  fs.writeFileSync(
    path.join(root, 'public-api.yaml'),
    'openapi: 3.1.0\ninfo:\n  title: Penvire Lab API\n  version: 0.2.0\npaths: {}\n',
  );
  return root;
}

test('collectSpecs discovers bundled service specs and merged public-api', () => {
  const dir = makeTempBuildDir();
  const specs = collectSpecs(dir);
  assert.deepEqual(
    specs.map((s) => s.label),
    ['service:identity', 'public-api'],
  );
});

test('stripEntityIds removes Postman entity IDs across info, nested items, responses, events, and variables', () => {
  const raw = {
    id: 'col-id',
    uid: 'owner-col-id',
    info: {
      _postman_id: 'col-id',
      uid: 'owner-col-id',
      name: 'Penvire Lab Identity',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      lastUpdatedBy: '12345',
    },
    variable: [{ id: 'var-1', key: 'baseUrl', value: '/' }],
    event: [{ id: 'ev-1', listen: 'prerequest', script: { id: 'sc-1', exec: ['// ok'] } }],
    item: [
      {
        id: 'folder-1',
        uid: 'owner-folder-1',
        name: 'OAuth',
        item: [
          {
            id: 'req-1',
            uid: 'owner-req-1',
            name: 'Authorize',
            request: { method: 'GET', url: '{{baseUrl}}/authorize' },
            event: [{ id: 'ev-2', listen: 'test', script: { id: 'sc-2', exec: ['// test'] } }],
            response: [{ id: 'res-1', uid: 'owner-res-1', name: '200 OK', body: '{"id":"keep"}' }],
          },
        ],
      },
    ],
  };

  const cleaned = stripEntityIds(raw);
  assert.deepEqual(cleaned, {
    info: {
      name: 'Penvire Lab Identity',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    variable: [{ key: 'baseUrl', value: '/' }],
    event: [{ listen: 'prerequest', script: { exec: ['// ok'] } }],
    item: [
      {
        name: 'OAuth',
        item: [
          {
            name: 'Authorize',
            request: { method: 'GET', url: '{{baseUrl}}/authorize' },
            event: [{ listen: 'test', script: { exec: ['// test'] } }],
            response: [{ name: '200 OK', body: '{"id":"keep"}' }],
          },
        ],
      },
    ],
  });
});

test('configureCollection sets OAuth 2.0 PKCE auth and variables for identity and public-api', () => {
  const identity = configureCollection(
    { info: { name: 'Penvire Lab Identity' }, variable: [{ key: 'baseUrl', value: '/' }], item: [] },
    { label: 'service:identity', authConfig: AUTH_CONFIG },
  );
  assert.equal(identity.auth.type, 'oauth2');
  const idAuth = Object.fromEntries(identity.auth.oauth2.map((entry) => [entry.key, entry.value]));
  assert.equal(idAuth.grant_type, 'authorization_code_with_pkce');
  assert.equal(idAuth.challengeAlgorithm, 'S256');
  assert.equal(idAuth.authUrl, '{{baseUrl}}/authorize');
  assert.equal(idAuth.accessTokenUrl, '{{baseUrl}}/token');
  assert.equal(idAuth.useBrowser, true);
  assert.equal(idAuth.client_authentication, 'body');
  const idVars = Object.fromEntries(identity.variable.map((v) => [v.key, v.value]));
  assert.equal(idVars.baseUrl, 'https://auth.penvire.localhost:8443');
  assert.equal(idVars.clientId, 'penvire-postman');
  assert.equal(idVars.redirectUri, 'https://oauth.pstmn.io/v1/callback');

  const publicApi = configureCollection(
    {
      info: { name: 'Penvire Lab public API' },
      variable: [{ key: 'baseUrl', value: 'https://api.penvire.dev' }],
      item: [],
    },
    { label: 'public-api', authConfig: AUTH_CONFIG },
  );
  const pubAuth = Object.fromEntries(publicApi.auth.oauth2.map((entry) => [entry.key, entry.value]));
  assert.equal(pubAuth.authUrl, '{{authBaseUrl}}/authorize');
  assert.equal(pubAuth.accessTokenUrl, '{{authBaseUrl}}/token');
  const pubVars = Object.fromEntries(publicApi.variable.map((v) => [v.key, v.value]));
  assert.equal(pubVars.baseUrl, 'https://api.penvire.localhost:8443');
  assert.equal(pubVars.authBaseUrl, 'https://auth.penvire.localhost:8443');
});

test('syncSpecsToPostman creates collections and applies OAuth 2.0 PKCE config', async () => {
  const dir = makeTempBuildDir();
  const replaced = [];
  let seq = 1;
  const client = {
    async listCollections() {
      return [];
    },
    async importOpenApi(doc) {
      return { uid: `new-${seq++}`, name: doc.info.title };
    },
    async getCollection(uid) {
      return { info: { name: `collection-${uid}` }, variable: [{ key: 'baseUrl', value: '/' }], item: [] };
    },
    async replaceCollection(uid, collection) {
      replaced.push({ uid, authType: collection.auth?.type });
    },
    async deleteCollection() {
      throw new Error('should not delete on create');
    },
  };

  const results = await syncSpecsToPostman({
    specs: collectSpecs(dir),
    client,
    authConfig: AUTH_CONFIG,
    log: () => {},
  });
  assert.deepEqual(results, [
    { label: 'service:identity', name: 'Penvire Lab Identity', uid: 'new-1', action: 'created' },
    { label: 'public-api', name: 'Penvire Lab API', uid: 'new-2', action: 'created' },
  ]);
  assert.deepEqual(replaced, [
    { uid: 'new-1', authType: 'oauth2' },
    { uid: 'new-2', authType: 'oauth2' },
  ]);
});

test('syncSpecsToPostman updates existing collections in place and deletes temporary imports', async () => {
  const dir = makeTempBuildDir();
  const calls = [];
  let seq = 1;
  const client = {
    async listCollections() {
      return [
        { uid: 'existing-identity', name: 'Penvire Lab Identity' },
        { uid: 'existing-public', name: 'Penvire Lab API' },
      ];
    },
    async importOpenApi(doc) {
      const uid = `tmp-${seq++}`;
      calls.push(['import', doc.info.title, uid]);
      return { uid, name: doc.info.title };
    },
    async getCollection(uid) {
      calls.push(['get', uid]);
      return {
        info: { _postman_id: `pm-${uid}`, uid, name: `collection-${uid}` },
        item: [{ id: `item-${uid}`, uid: `owner-item-${uid}`, name: 'Ping' }],
      };
    },
    async replaceCollection(uid, collection) {
      assert.equal(collection.info._postman_id, undefined);
      assert.equal(collection.info.uid, undefined);
      assert.equal(collection.item[0].id, undefined);
      assert.equal(collection.item[0].uid, undefined);
      calls.push(['replace', uid, collection.auth?.type ?? 'none']);
    },
    async deleteCollection(uid) {
      calls.push(['delete', uid]);
    },
  };

  const results = await syncSpecsToPostman({
    specs: collectSpecs(dir),
    client,
    authConfig: AUTH_CONFIG,
    log: () => {},
  });
  assert.deepEqual(results, [
    { label: 'service:identity', name: 'Penvire Lab Identity', uid: 'existing-identity', action: 'updated' },
    { label: 'public-api', name: 'Penvire Lab API', uid: 'existing-public', action: 'updated' },
  ]);
  assert.deepEqual(calls, [
    ['import', 'Penvire Lab Identity', 'tmp-1'],
    ['get', 'tmp-1'],
    ['replace', 'existing-identity', 'oauth2'],
    ['delete', 'tmp-1'],
    ['import', 'Penvire Lab API', 'tmp-2'],
    ['get', 'tmp-2'],
    ['replace', 'existing-public', 'oauth2'],
    ['delete', 'tmp-2'],
  ]);
});

test('syncSpecsToPostman cleans up temporary import if replace fails', async () => {
  const dir = makeTempBuildDir();
  const deleted = [];
  const client = {
    async listCollections() {
      return [{ uid: 'existing-identity', name: 'Penvire Lab Identity' }];
    },
    async importOpenApi(doc) {
      return { uid: 'tmp-1', name: doc.info.title };
    },
    async getCollection() {
      return { info: { name: 'Penvire Lab Identity' }, item: [] };
    },
    async replaceCollection() {
      throw new Error('upstream 500');
    },
    async deleteCollection(uid) {
      deleted.push(uid);
    },
  };

  await assert.rejects(
    () => syncSpecsToPostman({ specs: [collectSpecs(dir)[0]], client, authConfig: AUTH_CONFIG, log: () => {} }),
    /upstream 500/,
  );
  assert.deepEqual(deleted, ['tmp-1']);
});

test('createPostmanClient requires apiKey, workspaceId, and baseUrl', () => {
  assert.throws(
    () => createPostmanClient({ apiKey: '', workspaceId: 'ws-1', baseUrl: 'https://api.example.test' }),
    /POSTMAN_API_KEY/,
  );
  assert.throws(
    () => createPostmanClient({ apiKey: 'key', workspaceId: '', baseUrl: 'https://api.example.test' }),
    /POSTMAN_WORKSPACE_ID/,
  );
  assert.throws(
    () => createPostmanClient({ apiKey: 'key', workspaceId: 'ws-1', baseUrl: '' }),
    /POSTMAN_API_URL/,
  );
});
