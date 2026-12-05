"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createReadStream } = fs;
const abMod = require("./ab-mod.cjs");
const files = require("./files.cjs");
const { gameFingerprint } = require("./build-fingerprint.cjs");
const { modId } = require("./reload.cjs");
const i18n = require("../../../shared/i18n/core.cjs");

const MARKER = ".qaqr-generated";
const IDENT = "arknights-bundles-v1";
const INDEX = "bundle-index.json";
const CACHE = "cache.json";
// Bump when the build output or cached recipe changes. Byte-identical worker
// changes, such as parallel compression, can reuse the existing generation.
const CACHE_SCHEMA = 1;
const slash = value => value.split(path.sep).join("/");
const key = value => value.toLowerCase();
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

function version(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":") : "";
}

function relativeFile(root, relative) {
  const target = path.join(root, abMod.safeRelative(relative));
  if (!files.inside(target, root)) throw Error(i18n.t("arknights.errors.invalidManifest"));
  files.assertNoLinks(target);
  return target;
}

async function digest(file) {
  const checksum = crypto.createHash("sha256");
  for await (const chunk of createReadStream(file)) checksum.update(chunk);
  return checksum.digest("hex");
}

function readJson(file) {
  files.assertNoLinks(file);
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
}

function readCache(root) {
  const cache = readJson(path.join(root, CACHE));
  return cache?.schemaVersion === CACHE_SCHEMA && Array.isArray(cache.bundles) ? cache : null;
}

function owned(directory) {
  files.assertNoLinks(directory);
  if (!fs.existsSync(path.join(directory, MARKER))) throw Error(i18n.t("arknights.errors.unowned"));
}

function restore(directory) {
  const previous = directory + ".previous";
  if (!fs.existsSync(directory) && fs.existsSync(previous)) {
    owned(previous);
    files.renameDirectory(previous, directory);
  }
}

function replaceDirectory(stage, directory) {
  const previous = directory + ".previous";
  restore(directory);
  if (fs.existsSync(directory)) owned(directory);
  if (fs.existsSync(previous)) {
    owned(previous);
    fs.rmSync(previous, { recursive: true });
  }
  if (fs.existsSync(directory)) files.renameDirectory(directory, previous);
  try { files.renameDirectory(stage, directory); }
  catch (error) { restore(directory); throw error; }
  try { fs.rmSync(previous, { recursive: true, force: true }); } catch { /* The new tree is already committed. */ }
}

function publishCache(stage, destination, { gameVersion, inputVersion, bundles }) {
  fs.writeFileSync(path.join(stage, MARKER), IDENT);
  fs.writeFileSync(path.join(stage, CACHE), JSON.stringify({ schemaVersion: CACHE_SCHEMA, gameVersion, inputVersion, bundles }));
  replaceDirectory(stage, destination);
}

function stageFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try { fs.linkSync(source, target); }
  catch { fs.copyFileSync(source, target); }
}

function manifestText(p, header, rows) {
  const fields = [[header, header.endsWith("PATCH") ? "1" : "2"], ["GAME", p.gamePath], ...rows];
  if (fields.some(row => row.some(value => /[\t\r\n]/.test(value)))) throw Error(i18n.t("arknights.errors.invalidManifest"));
  return fields.map(row => row.join("\t")).join("\n") + "\n";
}

function createBundleCache({ runWorker }) {
  const modDirectory = entry => path.join(path.dirname(entry.path), path.basename(entry.path).replace(files.DISABLED, ""));
  const rootFor = p => path.join(p.root, "Mod-Bundles");
  const stageFor = root => path.join(root, `.build-${crypto.randomUUID()}`);
  let pending = Promise.resolve();

  function enqueue(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  function cacheContext(p) {
    const root = rootFor(p);
    files.assertOutsideGame(root, p.gamePath);
    fs.mkdirSync(root, { recursive: true });
    return { root, gameVersion: gameFingerprint(p.gamePath) };
  }

  const originalVersion = (p, source) => version(relativeFile(path.dirname(p.gamePath), source));
  function inputVersion(entry, report) {
    const inputs = [
      [...(entry.characterIds || [])].sort(),
      [...report.files, ...report.manifests].filter(file => file.ext !== ".txt")
        .sort((a, b) => a.relative.localeCompare(b.relative))
        .map(file => [slash(file.relative), file.dev, file.ino, file.size, file.mtimeMs]),
    ];
    // Recheck older voice caches whose worker inferred the clip from the WAV filename.
    const voices = report.identities.filter(row => /\.wav$/i.test(row.path));
    if (voices.length) inputs.push(voices.map(row => [slash(path.relative(entry.path, row.path)), row.bundle, row.key]).sort());
    return hash(JSON.stringify(inputs));
  }

  async function prepareMods(p, entries, { verify = false, deferred = false } = {}) {
    const context = cacheContext(p);
    const ready = new Map(), errors = new Map(), jobs = [];
    for (const entry of entries) {
      try {
        const report = files.inspect(entry.path);
        if (report.ab || !report.resources.some(file => ![".txt", ".ini"].includes(file.ext))) continue;
        // Raw PC/mobile bundles still use the existing conversion dialog.
        files.assertLoadable(entry.path);
        const root = path.join(context.root, modId(modDirectory(entry)));
        restore(root);
        const current = readCache(root);
        const input = inputVersion(entry, report);
        const compatible = current?.gameVersion === context.gameVersion;
        const intact = compatible && current.inputVersion === input && current.bundles.every(row => {
          return row.originalVersion === originalVersion(p, row.source) && version(relativeFile(root, row.replacement));
        });
        let checked = intact;
        if (checked && verify) {
          for (const row of current.bundles) {
            const file = relativeFile(root, row.replacement);
            if (await digest(file) !== row.replacementSha256) { checked = false; break; }
          }
        }
        if (checked) ready.set(entry.path, { root, bundles: current.bundles });
        else jobs.push({ entry, root, input, output: stageFor(context.root), reuse: compatible ? { root, bundles: current.bundles } : undefined });
      } catch (error) { errors.set(entry.path, error.message); }
    }

    // A legacy library can contain thousands of Mods. Pass only paths to the
    // worker and write bundle metadata beside the results to bound IPC size.
    for (let offset = 0; offset < jobs.length; offset += 96) {
      const batch = jobs.slice(offset, offset + 96);
      try {
        const planFile = path.join(context.root, `.jobs-${crypto.randomUUID()}.json`);
        let result;
        try {
          fs.writeFileSync(planFile, JSON.stringify(batch.map(job => ({ source: job.entry.path, output: job.output, characterIds: job.entry.characterIds, reuse: job.reuse }))));
          result = await runWorker({ action: "prepare-mods", gamePath: p.gamePath, gameVersion: context.gameVersion,
            originalIndex: path.join(context.root, "original-bundles.json"), planFile });
        } finally { fs.rmSync(planFile, { force: true }); }
        for (const [index, job] of batch.entries()) {
          const response = result.results?.[index];
          try {
            if (!response?.success) throw Error(response?.error || i18n.t("arknights.errors.workerFailed"));
            if (gameFingerprint(p.gamePath) !== context.gameVersion || inputVersion(job.entry, files.inspect(job.entry.path)) !== job.input) throw Error(i18n.t("arknights.errors.changed"));
            const records = path.join(job.output, "bundle-output.json");
            const bundles = readJson(records).map(row => ({ ...row, originalVersion: originalVersion(p, row.source) }));
            fs.rmSync(records);
            publishCache(job.output, job.root, { ...context, inputVersion: job.input, bundles });
            ready.set(job.entry.path, { root: job.root, bundles });
          } catch (error) { errors.set(job.entry.path, error.message); }
        }
      } catch (error) {
        for (const job of batch) errors.set(job.entry.path, error.message);
      } finally {
        for (const job of batch) if (fs.existsSync(job.output)) fs.rmSync(job.output, { recursive: true, force: true });
      }
    }
    if (errors.size && !deferred) {
      const entry = entries.find(item => errors.has(item.path));
      throw Error(`${entry.name || path.basename(entry.path)} · ${errors.get(entry.path)}`);
    }
    return { ready, errors };
  }

  function loadPrebuilt(p, entry, id) {
    const config = abMod.readConfig(entry.path);
    if (!config) return [];
    return abMod.bundleTargets(p.gamePath, entry.path, config).map(row => {
      if (!row.source) throw Error(`${entry.name} · ${i18n.t("arknights.errors.abConfigInvalid")} (${row.target})`);
      const logical = row.target.replace(/^Arknights_Data\/(?:StreamingAssets\/AB\/Windows|PersistentData\/Bundles)\//i, "");
      const payload = relativeFile(entry.path, slash(row.relative));
      return { source: row.target, logical, payload, inputs: [`${id}/${slash(row.relative)}`], assetBundle: true, replacementSha256: hash(version(payload)) };
    });
  }

  async function selectRoutes(p, entries, only = null, ready = null) {
    if (!ready) ({ ready } = await prepareMods(p, entries));
    const groups = new Map();
    const add = row => {
      const group = key(row.source);
      if (only && !only.has(group)) return;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(row);
    };
    for (const entry of entries) {
      const id = modId(entry.path);
      for (const row of loadPrebuilt(p, entry, id)) add(row);
      const cache = ready.get(entry.path);
      for (const row of cache?.bundles || []) add({ ...row, payload: relativeFile(cache.root, row.replacement),
        inputs: row.inputs.map(input => `${id}/${input}`),
        targets: row.targets.map(([target, file, alpha]) => [target, `${id}/${file}`, alpha ? `${id}/${alpha}` : null]),
      });
    }

    const routes = [], merge = [];
    const context = cacheContext(p);
    const approvedPairs = readJson(path.join(p.destination, ".qaqr-m4a.json"))?.approvedResourcePairs || [];
    for (const group of groups.values()) {
      const prebuilt = group.filter(row => row.assetBundle);
      if (prebuilt.length > 1) throw Error(`Multiple AssetBundle Mods replace the same bundle: ${prebuilt[0].source}`);
      if (prebuilt.length || group.length === 1) { routes.push(prebuilt[0] || group[0]); continue; }
      const [first] = group;
      const inputs = [...new Set(group.flatMap(row => row.inputs))];
      const inputSet = new Set(inputs);
      const approvals = approvedPairs.filter(pair => pair.every(item => inputSet.has(item.file)));
      const input = hash(JSON.stringify([group.map(row => [row.inputs, row.buildKey, row.replacementSha256]), approvals]));
      const root = path.join(context.root, `merged-${hash(JSON.stringify([key(first.source), input]))}`);
      restore(root);
      const cached = readCache(root);
      const row = cached?.bundles[0];
      if (cached?.inputVersion === input && cached.gameVersion === context.gameVersion && row && version(relativeFile(root, row.replacement))) {
        routes.push({ ...row, payload: relativeFile(root, row.replacement) });
      } else merge.push({ source: first.source, logical: first.logical, targets: group.flatMap(row => row.targets), input, root });
    }

    if (merge.length) {
      const stage = stageFor(context.root);
      const planFile = path.join(context.root, `.compose-${crypto.randomUUID()}.json`);
      try {
        fs.writeFileSync(planFile, JSON.stringify(merge.map(({ source, logical, targets }) => ({ source, logical, targets }))));
        await runWorker({ action: "compose-bundles", source: p.destination, gamePath: p.gamePath, output: stage, planFile });
        const records = new Map(readJson(path.join(stage, "bundle-output.json")).map(row => [key(row.source), row]));
        for (const job of merge) {
          const row = records.get(key(job.source));
          const partial = stageFor(context.root);
          try {
            stageFile(relativeFile(stage, row.replacement), relativeFile(partial, row.replacement));
            publishCache(partial, job.root, { ...context, inputVersion: job.input, bundles: [row] });
            routes.push({ ...row, payload: relativeFile(job.root, row.replacement) });
          } finally { fs.rmSync(partial, { recursive: true, force: true }); }
        }
      } finally {
        fs.rmSync(planFile, { force: true });
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }
    return routes.sort((a, b) => key(a.source).localeCompare(key(b.source)));
  }

  async function buildPatch(p, entries, { output, source, previousBundles }) {
    files.assertOutsideGame(output, p.gamePath);
    const selected = entries.find(entry => entry.path === source);
    const id = modId(modDirectory({ path: source }));
    const prior = previousBundles.filter(row => row.inputs?.some(input => input.startsWith(id + "/")));
    const { ready } = await prepareMods(p, entries);
    const added = selected ? [...loadPrebuilt(p, selected, id), ...(ready.get(source)?.bundles || [])] : [];
    const affected = new Set([...prior, ...added].map(row => key(row.source)));
    const routes = await selectRoutes(p, entries, affected, ready);
    const active = new Set(routes.map(row => key(row.source)));
    const bundles = [], removedBundles = [], manifest = [];
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.mkdirSync(output);
    for (const { payload, ...row } of routes) {
      const replacement = "bundles/" + row.source;
      stageFile(payload, relativeFile(output, replacement));
      const sourceSha256 = row.sourceSha256 || await digest(relativeFile(path.dirname(p.gamePath), row.source));
      const replacementSha256 = row.assetBundle ? await digest(payload) : row.replacementSha256;
      manifest.push(["BUNDLE", row.source, replacement, sourceSha256, replacementSha256]);
      bundles.push({ ...row, replacement, sourceSha256, replacementSha256 });
    }
    for (const row of prior) {
      if (active.has(key(row.source))) continue;
      const sourceSha256 = row.sourceSha256 || await digest(relativeFile(path.dirname(p.gamePath), row.source));
      manifest.push(["REMOVE", row.source, sourceSha256]);
      removedBundles.push({ source: row.source, logical: row.logical, sourceSha256 });
    }
    fs.writeFileSync(path.join(output, "manifest.tsv"), manifestText(p, "QAQR-ARKNIGHTS-PATCH", manifest));
    return { bundles, removedBundles };
  }

  async function publish(p, entries) {
    files.assertOutsideGame(p.bundleRoot, p.gamePath);
    const routes = await selectRoutes(p, entries);
    if (routes.length > 4096) throw Error(i18n.t("arknights.errors.tooLarge"));
    const manifest = path.join(p.bundleRoot, "manifest.tsv");
    restore(p.bundleRoot);
    if (fs.existsSync(p.bundleRoot)) owned(p.bundleRoot);
    else {
      const stage = stageFor(p.root);
      try {
        fs.mkdirSync(stage);
        fs.writeFileSync(path.join(stage, MARKER), IDENT);
        files.renameDirectory(stage, p.bundleRoot);
      } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    }
    const index = path.join(p.bundleRoot, INDEX);
    const prior = readJson(index)?.bundles;
    const previous = new Map(Array.isArray(prior) ? prior.map(row => [row.replacement, row]) : []);
    const objects = path.join(p.bundleRoot, "objects");
    files.assertNoLinks(objects);
    const bundles = routes.map(({ payload, ...row }) => {
      const payloadVersion = version(payload);
      const replacement = `objects/${hash(JSON.stringify([row.source, row.replacementSha256, payloadVersion]))}.ab`;
      const target = relativeFile(p.bundleRoot, replacement);
      const before = previous.get(replacement);
      let publishedVersion = version(target);
      if (!publishedVersion || publishedVersion !== before?.publishedVersion) {
        const stage = stageFor(objects);
        try {
          stageFile(payload, stage);
          files.renameDirectory(stage, target);
        } finally { fs.rmSync(stage, { force: true }); }
        publishedVersion = version(target);
      }
      return { ...row, replacement, publishedVersion };
    });
    const contents = manifestText(p, "QAQR-ARKNIGHTS-BUNDLES",
      bundles.map(row => ["BUNDLE", row.source, row.replacement, row.replacementSha256]));
    const catalog = JSON.stringify({ schemaVersion: 1, bundles });
    const cached = fs.existsSync(manifest) && fs.readFileSync(manifest, "utf8") === contents &&
      fs.existsSync(index) && fs.readFileSync(index, "utf8") === catalog;
    if (!cached) {
      // Publish the new route table only after every replacement is ready.
      // File names include the payload generation, so unrelated routes keep
      // their files even on drives or accounts without hard-link support.
      for (const [file, data] of [[index, catalog], [manifest, contents]]) {
        files.assertNoLinks(file);
        const stage = stageFor(p.bundleRoot);
        try {
          fs.writeFileSync(stage, data);
          files.renameDirectory(stage, file);
        } finally { fs.rmSync(stage, { force: true }); }
      }
      const active = new Set(bundles.map(row => path.basename(row.replacement)));
      if (fs.existsSync(objects)) {
        for (const name of fs.readdirSync(objects)) {
          if (/^[a-f0-9]{64}\.ab$/.test(name) && !active.has(name)) {
            try { fs.rmSync(path.join(objects, name), { force: true }); } catch {}
          }
        }
      }
    }
    for (const name of ["bundles", "reloads"]) {
      const directory = path.join(p.bundleRoot, name);
      try {
        files.assertNoLinks(directory);
        fs.rmSync(directory, { recursive: true, force: true });
      } catch { /* Obsolete launch or patch data can be cleaned up on the next launch. */ }
    }
    return { success: true, manifest, bundleCount: bundles.length, cached, experimental: true };
  }

  return {
    prepareMods: (p, entries, options) => enqueue(() => prepareMods(p, entries, options)),
    publish: (p, entries) => enqueue(() => publish(p, entries)),
    buildPatch: (p, entries, options) => enqueue(() => buildPatch(p, entries, options)),
  };
}

module.exports = { createBundleCache };
