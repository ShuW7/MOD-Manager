"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseIni } = require("./ab-mod.cjs");
const i18n = require("../../../shared/i18n/core.cjs");

const AUDIO_ROOT = "audio/sound_beta_2";
const LANGUAGES = { voice_cn: "cn", cn: "cn", voice: "jp", voice_jp: "jp", jp: "jp" };
const CHARACTER = /^char_\d+_[a-z0-9]+(?:_[a-z0-9]+)*(?:#[a-z0-9]+)?$/i;
const CLIP = /^[a-z0-9_#-]+$/i;
const withoutPathId = stem => stem.replace(/_-?\d{6,}$/, "");
const invalid = detail => Error(`${i18n.t("arknights.errors.invalidManifest")} (mod.ini: ${detail})`);

function relative(value) {
  const name = value.replace(/\\/g, "/");
  if (/[<>:"|?*\x00-\x1f]/.test(name) || name.split("/").some(part => !part || part === ".." || /[. ]$/.test(part))) throw invalid(value);
  return name;
}

function readVoiceBindings(root, entries) {
  const configs = new Map(), files = new Map(), ignored = new Set(), bindings = new Map();
  if (!entries.some(file => file.ext === ".wav")) return { bindings, ignored, configs };
  const boundary = path.resolve(root);
  for (const entry of entries) {
    if (entry.name.toLowerCase() !== "mod.ini") continue;
    const { mod, map } = parseIni(fs.readFileSync(entry.path, "utf8"));
    const directory = path.dirname(path.resolve(entry.path));
    if (mod?.type?.toLowerCase() === "audio") configs.set(directory.toLowerCase(), { mod, map, directory });
  }

  for (const file of entries) {
    if (file.ext !== ".wav") continue;
    let directory = path.dirname(path.resolve(file.path));
    while (directory !== boundary && !configs.has(directory.toLowerCase())) directory = path.dirname(directory);
    const config = configs.get(directory.toLowerCase());
    if (!config) continue;
    if (!files.has(config)) files.set(config, []);
    files.get(config).push(file);
  }

  for (const [config, wavs] of files) {
    const { mod, map, directory } = config;
    const character = (mod.character || "").toLowerCase();
    const language = (mod.voice_group || "voice_cn").toLowerCase();
    const group = Object.hasOwn(LANGUAGES, language) && LANGUAGES[language];
    if (!CHARACTER.test(character) || !group || (mod.asset_root || AUDIO_ROOT).replace(/\\/g, "/").toLowerCase() !== AUDIO_ROOT) throw invalid("asset_root / character / voice_group");
    const bundle = `${AUDIO_ROOT}/${group === "cn" ? "voice_cn" : "voice"}/${character}.ab`;
    const audioRoot = mod.audio_root === "." ? directory : path.join(directory, relative(mod.audio_root || "wav"));
    const auto = !["0", "false", "no", "off"].includes((mod.auto_map_by_stem || "true").toLowerCase());
    const audioFiles = new Map(wavs.map(file => [path.resolve(file.path).toLowerCase(), file]));
    const explicit = new Map(), mappedClips = new Set();
    for (const [clip, filename] of Object.entries(map || {})) {
      const source = path.join(audioRoot, relative(filename)).toLowerCase();
      if (!CLIP.test(clip) || !audioFiles.has(source) || explicit.has(source)) throw invalid(`${clip} = ${filename}`);
      explicit.set(source, clip);
      mappedClips.add(clip);
    }
    let count = 0;
    for (const source of audioFiles.keys()) {
      const local = path.relative(audioRoot.toLowerCase(), source);
      const stem = withoutPathId(path.basename(source, ".wav"));
      const clip = explicit.get(source) || (auto && local && !local.startsWith(".." + path.sep) && !path.isAbsolute(local) && !mappedClips.has(stem) && CLIP.test(stem) ? stem : "");
      if (clip) {
        bindings.set(source, { bundle, target: `voice_${group}_${character}_${clip}.wav` });
        count++;
      } else ignored.add(source);
    }
    if (!count) throw invalid("[map]");
  }
  return { bindings, ignored, configs };
}

module.exports = { readVoiceBindings };
