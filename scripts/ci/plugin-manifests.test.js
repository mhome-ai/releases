const test = require("node:test");
const assert = require("node:assert/strict");
const { prepareManifest, validateManifestKey } = require("./plugin-manifests");

test("repeated version publication reuses exact signed bytes", () => {
  let signs = 0;
  const verify = (manifest, signature) => assert.equal(signature, `signed:${manifest}`);
  const sign = (manifest) => { signs++; return `signed:${manifest}`; };
  const first = prepareManifest('{"version":"1.0.0"}', null, sign, verify);
  assert.equal(prepareManifest('{"version":"1.0.0"}', first, sign, verify), first);
  assert.equal(signs, 1);
  assert.throws(() => prepareManifest('{"version":"1.0.1"}', first, sign, verify), /changed at an existing version/);
});

test("malformed or invalid signed previous data cannot be reused", () => {
  const sign = () => { throw new Error("must not sign"); };
  assert.throws(() => prepareManifest("data", "{}", sign, () => {}), /Invalid existing/);
  const prior = JSON.stringify({schemaVersion: 1, kind: "meow.plugin.manifest-bundle", manifest: "data", signature: "bad"});
  assert.throws(() => prepareManifest("data", prior, sign, () => { throw new Error("Invalid signature"); }), /Invalid signature/);
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveProductTag } = require("./resolve-product-tag");

test("a Windows manifest is bound to its exact release identity and architecture", () => {
  const platform = resolveProductTag("pnw20261217-01").platform;
  const key = "plugins/windows/releases/1.0.1/windows-x64/manifest.bundle.json";
  const record = { id: "windows", version: "1.0.1", key };
  validateManifestKey(record, platform);
  for (const invalid of ["windows", "windows-arm64", "win32-x64", "../windows-x64"]) {
    assert.throws(() => validateManifestKey({ ...record, key: key.replace(platform, invalid) }, invalid));
  }
  for (const change of [{ id: "other" }, { version: "1.0.2" }, { id: "../windows" },
      { key: key + ".bak" }, { key: key.replace(platform, "linux-x64") }]) {
    assert.throws(() => validateManifestKey({ ...record, ...change }, platform));
  }
});

const integration = process.env.PLUGIN_TEST_INTEGRATION || path.resolve(__dirname, "../../../integration");
test("Integration generator and publisher agree on every product tag", {
  skip: !process.env.PLUGIN_TEST_INTEGRATION && !fs.existsSync(integration) && "requires adjacent Integration checkout",
}, (t) => {
  const { nativeTargets } = require(path.join(integration, "scripts/lib/native-targets"));
  const { writePluginManifests } = require(path.join(integration, "scripts/release/native/plugin-manifest"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin manifests "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [target, { prefix }] of Object.entries(nativeTargets)) {
    const platform = resolveProductTag(prefix + "20261217-01").platform;
    assert.equal(platform, target);
    const id = prefix === "pnw" ? "windows" : "example";
    const componentId = "node-" + id;
    const catalog = { components: { [componentId]: {
      version: "1.0.1", nodeMetadata: { plugin: { id, componentId } },
    } } };
    const [record] = writePluginManifests(catalog, target, dir);
    validateManifestKey(record, platform);
    assert.equal(catalog.components[componentId].manifestUrl, "https://install.mhome.ai/" + record.key);
    const data = fs.readFileSync(record.file, "utf8");
    const signed = prepareManifest(data, null, () => "signature", () => {});
    assert.equal(prepareManifest(data, signed, assert.fail, () => {}), signed);
  }
});
