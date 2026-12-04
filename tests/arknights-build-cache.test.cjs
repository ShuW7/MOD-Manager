const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { modId } = require('../app/src/main/games/arknights/reload.cjs');

const servicePath = require.resolve('../app/src/main/games/arknights/service.cjs');
const original = 'Arknights_Data/StreamingAssets/AB/Windows/chararts/char_002_amiya.ab';
const logical = 'chararts/char_002_amiya.ab';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(t) {
  const base = path.resolve(__dirname, '../test-results');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'arknights-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gamePath = path.join(root, 'game', 'Arknights.exe');
  const modFolderPath = path.join(root, 'Mods');
  const characterRootPath = path.join(modFolderPath, 'Amiya');
  const mod = path.join(characterRootPath, 'Appearance');
  const disabled = path.join(characterRootPath, 'DISABLED_Appearance');
  const textureName = 'illust_char_002_amiya_1.png';
  const data = path.join(root, 'data', 'Arknights');
  const cache = path.join(data, 'Mod-Bundles', modId(mod));
  const bundleRoot = path.join(data, 'PC-Bundles');
  write(gamePath, 'test fixture');
  write(path.join(path.dirname(gamePath), original), 'vanilla');
  write(path.join(disabled, textureName), 'texture bytes');
  const commands = [], builds = [];
  let failWorker = false;
  function outputBundle(output, targets, replacement) {
    write(path.join(output, 'bundles', logical), replacement);
    return { source: original, logical, replacement: 'bundles/' + logical, buildKey: sha(replacement),
      sourceSha256: sha('vanilla'), replacementSha256: sha(replacement), inputs: targets.map(row => row[1]), targets };
  }
  const dependencies = {
    electron: { app: {} },
    '../settings.cjs': { getGameById: () => ({ gamePath, modFolderPath }) },
    '../../config/store.cjs': { currentConfig: {} },
    '../../runtime/data-paths.cjs': { getDataRoot: () => path.dirname(data) },
    '../../core/logger.cjs': { logger: { info() {}, warn() {} } },
    '../../characters/directories.cjs': {
      ensureDefaultCharacterFolders() {},
      listCharacterDirectories: () => [{ displayName: 'Amiya', modCount: 1, characterRootPath }],
      resolveExistingStandardModDirectory: (_character, name) => {
        const candidate = path.join(characterRootPath, name);
        return fs.existsSync(candidate) ? candidate : path.join(characterRootPath, 'DISABLED_' + name);
      },
    },
    '../../characters/hidden.cjs': { isCharacterHidden: () => false, assertCharacterVisible() {} },
    '../../characters/catalog.cjs': { getCharacterAliasCandidates: () => ['char_002_amiya'] },
    '../../characters/skins.cjs': { assertSafeAppearancePathSegment: value => value },
    '../../mods/conflicts.cjs': { clearConflictCache() {} },
    '../../desktop/notifications.cjs': { notifyCharacterListChanged() {} },
    './component.cjs': {
      packageInfo: () => ({ manifest: { version: 'test' } }),
      resolveFile: relative => relative,
      async runNative([command]) { commands.push(command); return { success: true, pid: 1 }; },
    },
    'node:child_process': {
      spawn() {
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(),
        });
        child.stdin.end = payload => {
          const request = JSON.parse(payload);
          const plan = JSON.parse(fs.readFileSync(request.planFile, 'utf8'));
          builds.push({ ...request, plan });
          let response = { success: true };
          if (failWorker) {
            failWorker = false;
            response = { success: false, error: 'test worker failed' };
          } else if (request.action === 'prepare-mods') {
            response.results = plan.map(job => {
              const texture = fs.readdirSync(job.source).find(name => name.endsWith('.png'));
              const row = outputBundle(job.output, [[texture, texture, null]], fs.readFileSync(path.join(job.source, texture)));
              write(path.join(job.output, 'bundle-output.json'), JSON.stringify([row]));
              return { success: true };
            });
          } else {
            assert.equal(request.action, 'compose-bundles');
            const row = outputBundle(request.output, plan[0].targets, 'composed AB');
            write(path.join(request.output, 'bundle-output.json'), JSON.stringify([row]));
          }
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(JSON.stringify(response)));
            child.emit('close', 0);
          });
        };
        return child;
      },
    },
  };
  const load = Module._load;
  Module._load = function(request, parent, ...args) {
    return parent?.filename === servicePath && Object.hasOwn(dependencies, request)
      ? dependencies[request] : load.call(this, request, parent, ...args);
  };
  t.after(() => { Module._load = load; delete require.cache[servicePath]; });
  const service = require(servicePath);
  return { service, builds, commands, mod, disabled, cache, bundleRoot, gamePath, characterRootPath, textureName,
    toggle: enable => service.toggleMod({ characterName: 'Amiya', modName: 'Appearance', enable, autoReload: false }),
    active: () => {
      const { bundles } = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'bundle-index.json')));
      return fs.readFileSync(path.join(bundleRoot, bundles[0].replacement), 'utf8');
    },
    rejectNextWorker() { failWorker = true; },
  };
}

test('import prepares a disabled Mod once and toggling retains its cached AB', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.service.prebuildImportedMods([f.disabled]), []);
  assert.equal(f.builds.length, 1);
  assert.equal(f.builds[0].plan[0].source, f.disabled);
  // Existing caches stored the package checksum as a compatibility key.
  const metadata = path.join(f.cache, 'cache.json');
  const previous = JSON.parse(fs.readFileSync(metadata, 'utf8'));
  write(metadata, JSON.stringify({ ...previous, component: sha('previous component') }));
  await f.service.launch();
  assert.equal((await f.toggle(true)).success, true);
  await f.service.launch();
  assert.equal(f.active(), 'texture bytes');
  assert.equal((await f.toggle(false)).success, true);
  await f.service.launch();
  assert(fs.existsSync(path.join(f.cache, 'bundles', logical)));
  assert.equal((await f.toggle(true)).success, true);
  await f.service.launch();
  assert.equal(f.active(), 'texture bytes');
  assert.equal(f.builds.length, 1);
  assert.deepEqual(new Set(f.commands), new Set(['--status', '--launch']));
  assert.equal((await f.service.prepareLoader()).cached, true);
});

test('enabling detects a modified cached AB, failed repairs retain the previous generation', async t => {
  const f = fixture(t);
  await f.service.prebuildImportedMods([f.disabled]);
  assert.equal((await f.toggle(true)).success, true);
  await f.service.launch();
  assert.equal((await f.toggle(false)).success, true);
  write(path.join(f.cache, 'bundles', logical), 'edited cache');
  f.rejectNextWorker();
  assert.match((await f.toggle(true)).error, /test worker failed/);
  assert(fs.existsSync(f.disabled));
  assert.equal((await f.toggle(true)).success, true);
  assert.equal(f.builds[2].plan[0].reuse.root, f.cache);
  await f.service.launch();
  assert.equal(f.active(), 'texture bytes');
  write(path.join(f.mod, f.textureName), 'new texture bytes');
  await f.service.launch();
  assert.equal(f.active(), 'new texture bytes');
});

test('old loose Mods are prepared in a batch and overlapping recipes are reused, while prebuilt ABs skip the worker', async t => {
  const f = fixture(t);
  fs.renameSync(f.disabled, f.mod);
  const other = path.join(f.characterRootPath, 'Other');
  write(path.join(other, 'illust_char_002_amiya_2.png'), 'second texture');
  await f.service.launch();
  assert.deepEqual(f.builds.map(job => job.action), ['prepare-mods', 'compose-bundles']);
  assert.equal(f.builds[0].plan.length, 2);
  assert.equal(f.builds[1].plan[0].targets.length, 2);
  assert.equal(f.active(), 'composed AB');
  await f.service.launch();
  assert.equal(f.builds.length, 2);
  assert.equal((await f.toggle(false)).success, true);
  await f.service.launch();
  assert.equal(f.active(), 'second texture');
  const prebuilt = path.join(f.characterRootPath, 'Prebuilt');
  write(path.join(prebuilt, 'mod.ini'), '[mod]\ntype=AssetBundle\nkey_root=Arknights_Data/StreamingAssets/AB/Windows\nbundle_root=.\n');
  write(path.join(prebuilt, logical), 'UnityFS\0fixture');
  await f.service.prebuildImportedMods([prebuilt]);
  await f.service.launch();
  assert.equal(f.active(), 'UnityFS\0fixture');
  assert.equal(f.builds.length, 2);
});
