"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const abMod = require("./ab-mod.cjs");
const { assertNoLinks } = require("./files.cjs");
const i18n = require("../../../shared/i18n/core.cjs");

const { INSTALL, HOT, BUNDLE_PATH, SUFFIX, logicalKey, physicalNames } = require("./ab-bundle-path.cjs");
const OVERLAY_PREFIX = "Arknights_Data/StreamingAssets/AB/";

function readManifest(gamePath) {
  const root = abMod.gameRoot(gamePath);
  const manifestFile = [HOT, INSTALL].map(dir => path.join(root, dir, "hot_update_list.json"))
    .find(file => fs.existsSync(file));
  if (!manifestFile) throw Error(i18n.t("arknights.abRepair.manifestMissing"));
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(manifest.abInfos)) throw Error();
  } catch {
    throw Error(i18n.t("arknights.abRepair.manifestInvalid"));
  }
  const exact = new Set(), byLogical = new Map();
  for (const item of manifest.abInfos) {
    const name = item?.name;
    if (typeof name !== "string" || !/\.ab$/i.test(name) || /[\\:\x00-\x1f=]/.test(name) ||
        name.split("/").some(part => !part || part === "." || part === "..")) continue;
    const key = name.toLowerCase();
    if (exact.has(key)) continue;
    exact.add(key);
    const logical = logicalKey(name);
    if (!byLogical.has(logical)) byLogical.set(logical, []);
    byLogical.get(logical).push(name);
  }
  return { exact, byLogical, root };
}

function bundleKey(key) {
  const relative = abMod.safeRelative(key);
  return /\.ab$/i.test(relative) ? relative : relative + ".ab";
}

function available(root, relative) {
  const stat = fs.statSync(path.join(root, relative), { throwIfNoEntry: false });
  return !!stat?.isFile();
}

function planEntries(keyRoot, entries, { exact, byLogical, root }) {
  const issues = [];
  // Map keys are case-folded by the loader. A broad key_root does not carry
  // the capitalized path prefix its overlay lookup expects.
  const supportsOverlay = (keyRoot + "/").startsWith(OVERLAY_PREFIX);
  for (const entry of entries) {
    entry.original = keyRoot + "/" + entry.key;
    entry.target = entry.original;
    const match = BUNDLE_PATH.exec(entry.original);
    if (!match) continue;
    const [, prefix, name] = match;
    const installedNames = physicalNames(root, INSTALL, name);
    if (installedNames.length && physicalNames(root, HOT, name).length) {
      const installed = installedNames.find(item => item.toLowerCase() === name.toLowerCase())
        || (installedNames.length === 1 && installedNames[0]);
      if (!installed) issues.push({ target: entry.key, reason: "ambiguous" });
      else if (prefix.toLowerCase() !== INSTALL.toLowerCase() || installed.toLowerCase() !== name.toLowerCase())
        entry.target = INSTALL + "/" + installed;
      continue;
    }
    if (exact.has(name.toLowerCase())) continue;
    const candidates = byLogical.get(logicalKey(name)) || [];
    if (!candidates.some(candidate => SUFFIX.test(candidate))) continue;
    if (candidates.length !== 1) {
      issues.push({ target: entry.key, reason: "ambiguous" });
      continue;
    }
    const updated = candidates[0];
    const hot = HOT + "/" + updated, installed = INSTALL + "/" + updated;
    const hasHot = available(root, hot);
    if (!hasHot && !available(root, installed)) {
      issues.push({ target: entry.key, reason: "missing" });
      continue;
    }
    if (prefix.toLowerCase() === HOT.toLowerCase()) entry.target = hasHot ? hot : installed;
    else entry.target = hasHot && !supportsOverlay ? hot : INSTALL + "/" + updated;
  }
  const targets = new Map();
  for (const entry of entries) {
    const match = BUNDLE_PATH.exec(entry.target);
    const key = (match?.[2] || entry.target).toLowerCase();
    targets.set(key, (targets.get(key) || 0) + 1);
  }
  for (const entry of entries) {
    if (entry.target === entry.original) continue;
    const key = (BUNDLE_PATH.exec(entry.target)?.[2] || entry.target).toLowerCase();
    if (targets.get(key) > 1) {
      issues.push({ target: entry.key, reason: "duplicate" });
      entry.target = entry.original;
    }
  }
  return issues;
}

function updateIni(text, auto, entries, oldRoot, newRoot) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const keys = new Map(entries.map(entry => [entry.key.toLowerCase(), entry.target.slice(newRoot.length + 1)]));
  const map = entries.map(entry => `${keys.get(entry.key.toLowerCase())} = ${entry.relative}`);
  const hasAutoFlag = Object.hasOwn(abMod.parseIni(text).mod, "auto_map_by_stem");
  let section = "", wroteMap = false, wroteAutoFlag = false;
  const output = [];
  for (let line of lines) {
    const heading = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (heading) {
      section = heading[1].trim().toLowerCase();
      output.push(line);
      if (auto && section === "mod" && !hasAutoFlag && !wroteAutoFlag) {
        output.push("auto_map_by_stem = false");
        wroteAutoFlag = true;
      }
      if (auto && section === "map" && !wroteMap) {
        output.push(...map);
        wroteMap = true;
      }
      continue;
    }
    const assignment = /^\s*[;#]/.test(line) ? null : /^([ \t]*)([^=]+?)([ \t]*=.*)$/.exec(line);
    if (assignment) {
      const [, indent, key, value] = assignment;
      switch (section + ":" + key.trim().toLowerCase()) {
        case "mod:auto_map_by_stem":
          if (auto) line = line.replace(/=.*/, "= false");
          break;
        case "mod:key_root":
          if (oldRoot !== newRoot) line = line.replace(/=.*/, `= ${newRoot}`);
          break;
        default:
          if (section !== "map") break;
          if (auto) continue;
          const relative = bundleKey(key);
          const target = keys.get(relative.toLowerCase());
          if (target && target.toLowerCase() !== relative.toLowerCase()) line = indent + target + value;
      }
    }
    output.push(line);
  }
  if (auto && !wroteMap) {
    if (output.at(-1) !== "") output.push("");
    output.push("[map]", ...map, "");
  }
  return output.join(eol);
}

function repairMod(gamePath, directory, manifest) {
  const file = path.join(directory, "mod.ini");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  assertNoLinks(file);
  if (!stat.isFile()) return null;
  const original = fs.readFileSync(file);
  const text = original.toString("utf8");
  const config = abMod.parseConfig(text, file);
  if (!config) return null;
  const keyRoot = abMod.keyRootRelative(gamePath, config.keyRoot);
  const entries = config.auto
    ? abMod.abFiles(directory, config).map(file => ({ key: abMod.bundleKey(file, config), relative: file.relative }))
    : Object.entries(config.map).filter(([, value]) => value).map(([key, relative]) => ({ key: bundleKey(key), relative }));
  const issues = planEntries(keyRoot, entries, manifest);
  const count = entries.filter(entry => entry.target !== entry.original).length;
  if (!count) return { count, issues };
  if (!Buffer.from(text).equals(original) || entries.some(entry => !entry.key || /[=\r\n]/.test(entry.key))) {
    throw Error(i18n.t("arknights.abRepair.invalidConfig"));
  }
  const newRoot = entries.every(entry => entry.target.toLowerCase().startsWith(keyRoot.toLowerCase() + "/"))
    ? keyRoot : "Arknights_Data";
  const updated = updateIni(text, config.auto, entries, keyRoot, newRoot);
  const temporary = path.join(directory, `.qaqr-ab-repair-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, updated, { flag: "wx" });
    if (!fs.readFileSync(file).equals(original)) throw Error(i18n.t("arknights.errors.changed"));
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { count, issues };
}

function repairLibrary(gamePath, mods) {
  const manifest = readManifest(gamePath);
  const report = { repairedMods: 0, repairedMappings: 0, issues: [] };
  for (const mod of mods) {
    try {
      const result = repairMod(gamePath, mod.directory, manifest);
      if (!result) continue;
      if (result.count) report.repairedMods++;
      report.repairedMappings += result.count;
      report.issues.push(...result.issues.map(issue => ({ mod: mod.name, ...issue })));
    } catch (error) {
      report.issues.push({ mod: mod.name, reason: "error", detail: error.message });
    }
  }
  return report;
}

module.exports = { repairLibrary };
