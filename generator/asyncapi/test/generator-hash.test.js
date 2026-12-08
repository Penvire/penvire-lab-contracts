import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogSlice, generatorHash, staleServices } from '../generator-hash.js';

const files = [
  { path: 'generator/avro/build.gradle.kts', content: 'plugins { java }' },
  { path: 'generator/avro/src/main/java/A.java', content: 'class A {}' },
];

const buildScript = `
dependencies {
    implementation(platform(libs.quarkus.bom))
    implementation("org.apache.avro:avro-compiler")
    // libs.openapi.generator in a comment must be ignored
}
`;

const catalog = `
[versions]
quarkus = "3.40.1.2"
openapi-generator = "7.27.0"

[libraries]
quarkus-bom = { module = "io.quarkus.platform:quarkus-bom", version.ref = "quarkus" }

[plugins]
openapi-generator = { id = "org.openapi.generator", version.ref = "openapi-generator" }
`;

test('the hash ignores listing order but not paths or contents', () => {
  const hash = generatorHash(files);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(generatorHash([...files].reverse()), hash);
  assert.notEqual(generatorHash([files[0], { ...files[1], content: 'class A { }' }]), hash);
  assert.notEqual(generatorHash([files[0], { ...files[1], path: 'generator/avro/src/main/java/B.java' }]), hash);
});

test('a missing or different recorded hash marks the service stale', () => {
  const hash = generatorHash(files);
  assert.deepEqual(staleServices({ identity: `${hash}\n`, tenant: 'old', audit: undefined }, hash), ['tenant', 'audit']);
});

test('catalogSlice keeps only entries referenced by the Avro generator build script', () => {
  const base = catalogSlice(buildScript, catalog);
  const openapiBumped = catalogSlice(buildScript, catalog.replace('7.27.0', '7.28.0'));
  const quarkusBumped = catalogSlice(buildScript, catalog.replace('3.40.1.2', '4.0.1'));

  assert.equal(openapiBumped, base);
  assert.notEqual(quarkusBumped, base);
  assert.match(base, /quarkus = "3\.40\.1\.2"/);
  assert.doesNotMatch(base, /openapi-generator/);
});

test('catalogSlice rejects a missing referenced catalog entry', () => {
  assert.throws(
    () => catalogSlice('dependencies { implementation(libs.missing.lib) }', catalog),
    /missing\.lib/,
  );
});
