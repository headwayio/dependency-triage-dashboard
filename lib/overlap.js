"use strict";

// Read only package declarations in added/removed lockfile lines. A partial
// patch cannot establish coverage, and the full diff never leaves the server.
function packageChanges(files) {
  const names = new Set();
  let partial = !files.length;
  for (const {filename, patch} of files) {
    const lock = filename.split("/").pop();
    if (!patch) { partial = true; continue; }
    let npm;
    for (const line of patch.split("\n")) {
      const text = line.slice(1);
      const changed = /^[-+]/.test(line);
      if (lock==="package-lock.json" || lock==="npm-shrinkwrap.json") {
        if (line.startsWith("@@")) npm = null;
        const key = text.match(/^\s*"(?:.*\/)?node_modules\/([^"]+)":\s*\{/);
        if (key) npm = key[1];
        if (changed && (key || /^\s*"version":/.test(text))) {
          if (npm) names.add(npm);
          else partial = true;
        }
        continue;
      }
      if (!changed) continue;
      let match;
      if (lock==="Gemfile.lock") match=text.match(/^    ([\w.-]+) \(\d/);
      else if (lock==="go.sum" || lock==="go.mod") match=text.match(/^\s*(?:require )?(\S+)\s+v\d/);
      else if (lock==="pnpm-lock.yaml" || lock==="yarn.lock")
        match=text.match(/^(?:  )?["']?\/?((?:@[^/]+\/)?[\w.-]+)@/);
      else if (lock==="mix.lock") match=text.match(/^\s*"([^"]+)":/);
      else if (lock==="composer.lock") match=text.match(/^\s*"name": "([^"]+)"/);
      else partial=true;
      if (match) names.add(match[1]);
    }
  }
  return {packages:[...names].sort(),partial:partial || !names.size};
}
module.exports={packageChanges};
