"use strict";

const fs = require("node:fs");
const path = require("node:path");

const INSTALL = "Arknights_Data/StreamingAssets/AB/Windows";
const HOT = "Arknights_Data/PersistentData/Bundles";
const BUNDLE_PATH = /^(Arknights_Data\/(?:StreamingAssets\/AB\/Windows|PersistentData\/Bundles))\/(.+\.ab)$/i;
const SUFFIX = /\.[0-9a-f]{6}(?=\.ab$)/i;
const logicalKey = name => name.replace(SUFFIX, "").toLowerCase();

function physicalNames(root, prefix, name) {
  const dir = path.posix.dirname(name);
  const parent = path.join(root, prefix, dir);
  if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) return [];
  const key = logicalKey(path.posix.basename(name));
  return fs.readdirSync(parent, { withFileTypes: true })
    .filter(file => file.isFile() && logicalKey(file.name) === key)
    .map(file => path.posix.join(dir, file.name));
}

module.exports = { INSTALL, HOT, BUNDLE_PATH, SUFFIX, logicalKey, physicalNames };
