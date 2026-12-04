const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const main = path.resolve(__dirname, '../app/src/main');
const results = path.resolve(__dirname, '../test-results');
fs.mkdirSync(results, { recursive: true });

test('a duplicate launch returns before loading application or translation services', () => {
  const profile = fs.mkdtempSync(path.join(results, 'main-duplicate-'));
  const entry = path.join(main, 'index.js');
  const originalLoad = Module._load;
  const previousProfile = process.env.QAQR_USER_DATA;
  const paths = {};
  let quit = false;
  process.env.QAQR_USER_DATA = profile;
  Module._load = function (name, parent, isMain) {
    if (parent?.filename === entry) {
      if (name === 'electron') return { app: {
        setPath: (key, value) => { paths[key] = value; },
        setName() {},
        requestSingleInstanceLock() {
          assert.equal(paths.userData, profile);
          assert.equal(paths.sessionData, profile);
          return false;
        },
        quit() { quit = true; }
      } };
      assert(['path', 'fs'].includes(name), `Secondary process loaded ${name}`);
    }
    return originalLoad.call(this, name, parent, isMain);
  };
  try {
    require(entry);
    assert.equal(quit, true);
  } finally {
    Module._load = originalLoad;
    delete require.cache[entry];
    if (previousProfile === undefined) delete process.env.QAQR_USER_DATA;
    else process.env.QAQR_USER_DATA = previousProfile;
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('application services share current settings and preserve ordinary RAR extraction', async t => {
  const profile = fs.mkdtempSync(path.join(results, 'main-services-'));
  const originalLoad = Module._load;
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => {
    assert(!handlers.has(channel), `Duplicate IPC channel: ${channel}`);
    handlers.set(channel, handler);
  };
  const app = Object.assign(new EventEmitter(), {
    getPath: () => profile,
    getAppPath: () => profile,
    getVersion: () => '1.0.4',
    isPackaged: false,
    whenReady: () => new Promise(() => {}),
    commandLine: { appendSwitch() {} },
    disableHardwareAcceleration() {}
  });
  const electron = {
    app, ipcMain,
    BrowserWindow: { getAllWindows: () => [] },
    powerMonitor: new EventEmitter(),
    net: { fetch: () => { throw Error('Unexpected network request during initialization'); } },
    protocol: { registerSchemesAsPrivileged() {} },
    shell: {}, dialog: {}, session: {}, screen: {},
    globalShortcut: { unregisterAll() {} }
  };
  Module._load = function (name, parent, isMain) {
    if (name === 'electron') return electron;
    if (name === '@electron-toolkit/utils') return { is: { dev: false }, electronApp: {}, optimizer: {} };
    return originalLoad.call(this, name, parent, isMain);
  };
  try {
    for (const [relative, text] of [['arknights/Mods/MigrationConflict/mod.txt', 'legacy'], ['data/Arknights/Mods/MigrationConflict/mod.txt', 'different destination']]) {
      const file = path.join(profile, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    require(path.join(main, 'application.cjs')).startApplication({ name: 'QAQ-Revival' });
    const bridgeSource = fs.readFileSync(path.resolve(main, '../preload/index.js'), 'utf8');
    for (const [, channel] of bridgeSource.matchAll(/\.invoke\(["']([^"']+)["']/g)) {
      assert(handlers.has(channel), `Preload invokes an unregistered IPC channel: ${channel}`);
    }
    const invoke = (channel, payload) => {
      assert.equal(typeof handlers.get(channel), 'function', `Missing IPC channel: ${channel}`);
      return handlers.get(channel)({}, payload);
    };
    const initial = await invoke('get-config');
    assert.equal(initial.success, true);
    const arknightsState = await invoke('arknights:status');
    assert.equal(arknightsState.root, path.join(profile, 'arknights'));
    assert.match(arknightsState.migrationError, /conflicts/);
    const warning = require(path.join(main, 'games/path-warning.cjs'));
    const installRoot = path.join(profile, 'installed');
    for (const gameDirectory of ['Arknights/Mods', 'Custom/Mods']) assert.equal(warning.isDangerousManagedPath(path.join(installRoot, 'data', gameDirectory), installRoot), false);
    assert.equal(warning.isDangerousManagedPath(path.join(installRoot, 'resources/Mods'), installRoot), true);
    assert.equal(warning.isDangerousManagedPath(path.join(installRoot, 'data-old/Mods'), installRoot), true);
    assert.deepEqual(initial.config.games.map(game => game.id), ['arknights']);
    assert.equal((await invoke('game:list')).games.length, 1);
    assert.equal((await invoke('persist-bridge-games')).games.length, 1);
    assert.equal((await invoke('settings:update-random-launch', { manager: false })).success, true);
    assert.equal((await invoke('get-config')).config.randomLaunch.manager, false);
    assert.equal((await invoke('game:get-settings', 'arknights')).game.id, 'arknights');
    assert.equal((await invoke('i18n:set-language', 'zh-CN')).success, true);
    assert.equal((await invoke('i18n:get-language')).language, 'zh-CN');
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'config.json'), 'utf8')).language, 'zh-CN');
    assert.equal((await invoke('dev:save-publish-config', {})).success, false);

    const marketSettings = require(path.join(main, 'market/settings.cjs'));
    assert.equal(marketSettings.getMarketDownloadCacheDir(), path.join(profile, 'QAQR_DownloadCache'));
    const legacyCache = path.join(profile, 'QAQM_DownloadCache');
    fs.mkdirSync(legacyCache);
    fs.writeFileSync(path.join(legacyCache, 'saved.zip'), 'existing download');
    assert.equal(marketSettings.getMarketDownloadCacheDir(), legacyCache);
    fs.mkdirSync(path.join(profile, 'QAQR_DownloadCache'));
    assert.equal(marketSettings.getMarketDownloadCacheDir(), path.join(profile, 'QAQR_DownloadCache'));
    assert.equal(fs.readFileSync(path.join(legacyCache, 'saved.zip'), 'utf8'), 'existing download');

    const batchScan = require(path.join(main, 'imports/batch-scan.cjs'));
    const customCache = path.join(profile, 'custom-downloads');
    marketSettings.saveMarketDownloadSettings({ cacheDir: customCache });
    const cachePrefix = '12a84b2a1e56a294-';
    for (const cache of [legacyCache, path.join(profile, 'QAQR_DownloadCache'), customCache]) {
      assert.equal(batchScan.batchArchiveItem(path.join(cache, cachePrefix + '中文 Mod v1.2.7z')).name, '中文 Mod v1.2');
      assert.equal(batchScan.batchArchiveItem(path.join(cache, cachePrefix + cachePrefix + 'Mod.7z')).name, cachePrefix + 'Mod');
    }
    assert.equal(batchScan.batchArchiveItem(path.join(profile, cachePrefix + 'Mod.7z')).name, cachePrefix + 'Mod');
    assert.equal(batchScan.batchArchiveItem(path.join(customCache, '普通 Mod.7z')).name, '普通 Mod');

    const helperPaths = require(path.join(main, 'overlay/helper-paths.cjs'));
    const helper = path.join(profile, 'resources', 'QaqrKeyHelper.exe');
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(helper, 'test helper');
    assert.equal(helperPaths.getAutoOverlayCommandDefaults().overlayAutoReloadCommand, `"${helper}" f10`);
    for (const name of ['QaqrKeyHelper.exe', 'QaqmKeyHelper.exe']) {
      assert.equal(helperPaths.isManagedOverlayHelperCommand(`"D:\\fixture\\${name}" f10`, 'press_f10'), true);
    }

    const unrar = path.join(profile, 'resources', 'UnRAR.exe');
    fs.mkdirSync(path.dirname(unrar), { recursive: true });
    fs.writeFileSync(unrar, 'test extractor');
    const archive = path.join(profile, '安可 Normal.RAR');
    const destination = path.join(profile, 'extracted');
    fs.writeFileSync(archive, 'test archive');
    fs.mkdirSync(destination);
    let exitCode = 0;
    childProcess.spawn = (file, args, options) => {
      assert.equal(path.resolve(file), unrar);
      assert(args.includes(archive));
      assert.equal(options.windowsHide, true);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      process.nextTick(() => {
        if (!exitCode) fs.writeFileSync(path.join(destination, 'mod.ini'), '[TextureOverride]\nhash = deadbeef\n');
        else child.stderr.emit('data', Buffer.from('CRC Error'));
        child.emit('close', exitCode);
      });
      return child;
    };
    const { extractArchiveWithExternalTool } = require(path.join(main, 'archives/extract.cjs'));
    await extractArchiveWithExternalTool(archive, destination);
    assert.match(fs.readFileSync(path.join(destination, 'mod.ini'), 'utf8'), /deadbeef/);
    exitCode = 3;
    await assert.rejects(extractArchiveWithExternalTool(archive, destination), /UnRAR 解压失败.*CRC Error/);

    const arknights = require(path.join(main, 'games/arknights/service.cjs'));
    const sync = t.mock.method(arknights, 'onModsChanged', () => { throw Error('Disabled import triggered deployment'); });
    const prepare = t.mock.method(arknights, 'prepareImportedMod', arknights.prepareImportedMod);
    const notifications = require(path.join(main, 'desktop/notifications.cjs'));
    const notify = t.mock.method(notifications, 'notifyCharacterListChanged', notifications.notifyCharacterListChanged);
    const source = path.join(profile, 'local-mod-source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'illust_char_1001_amiya2.png'), 'fixture');
    const imported = await invoke('add-mod', { characterName: 'UI', filePath: source, modInfo: { name: 'single' } });
    assert.equal(imported.success, true, imported.error);
    assert.equal(imported.modName, 'single');
    assert.equal(path.basename(imported.targetPath), 'DISABLED_single');
    assert.equal(fs.existsSync(path.join(path.dirname(imported.targetPath), 'single')), false);

    const multiSource = path.join(profile, 'multiple-mod-source');
    for (const name of ['three', 'four']) fs.cpSync(source, path.join(multiSource, name), { recursive: true });
    const batch = await handlers.get('batch:add-mods')({ sender: { send() {} } }, { items: [
      { characterName: 'UI', filePath: source, modName: 'one' },
      { characterName: 'UI', filePath: source, modName: 'two' },
      { characterName: 'UI', filePath: multiSource, modName: 'multiple', installAsMultipleMods: true }
    ] });
    assert.deepEqual(batch.results.map(result => result.success), [true, true, true]);
    assert.deepEqual(prepare.mock.calls.map(call => path.basename(call.arguments[0])).sort(), ['DISABLED_four', 'DISABLED_one', 'DISABLED_single', 'DISABLED_three', 'DISABLED_two']);
    assert.deepEqual(notify.mock.calls.map(call => [call.arguments[1].reason, call.arguments[1].resourcesChanged]), [['mod-import', false], ['batch-import', false]]);
    assert.equal(sync.mock.callCount(), 0);

    sync.mock.mockImplementation(() => null);
    const integratedSource = path.join(profile, 'integrated-source');
    fs.cpSync(source, path.join(integratedSource, 'Mods', 'UI', 'bundled'), { recursive: true });
    const characterLibrary = path.dirname(imported.targetPath);
    const oldBackup = path.join(characterLibrary, '.qaqm-replacebak-fixture', 'old-active');
    fs.mkdirSync(oldBackup, { recursive: true });
    fs.writeFileSync(path.join(oldBackup, 'old.png'), 'old active resource');
    const integrated = await handlers.get('batch:add-mods')({ sender: { send() {} } }, { items: [
      { characterName: 'UI', filePath: integratedSource, expectedIntegratedPackage: true }
    ] });
    assert.equal(integrated.results[0].success, true, integrated.results[0].error);
    assert.equal(fs.existsSync(path.join(characterLibrary, 'DISABLED_bundled')), true);
    assert.equal(fs.existsSync(path.join(characterLibrary, 'old-active', 'old.png')), true);
    assert.equal(sync.mock.callCount(), 1, 'Recovery of an active Mod syncs once at the end of the batch');
  } finally {
    childProcess.spawn = originalSpawn;
    Module._load = originalLoad;
    for (const filename of Object.keys(require.cache)) {
      if (filename.startsWith(main + path.sep)) delete require.cache[filename];
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
