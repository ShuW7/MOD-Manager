"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { INSTALL, HOT } = require("./ab-bundle-path.cjs");

function fileVersion(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function gameFingerprint(executable) {
  const root = path.dirname(executable);
  const candidates = [executable, ...[INSTALL, HOT].flatMap(dir => [path.join(root, dir), path.join(root, dir, "hot_update_list.json")])];
  return candidates.map(file => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat ? fileVersion(stat) : "";
  }).join("|");
}

module.exports = { gameFingerprint };
