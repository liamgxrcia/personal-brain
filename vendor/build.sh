#!/bin/sh
# Rebuilds the vendored bundles in a throwaway folder. Nothing here runs when the app does.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$here/entry.mjs" "$tmp/"
cd "$tmp"
npm init -y >/dev/null
npm install --silent --ignore-scripts 3d-force-graph@1.81.9 three@0.188.0 d3-force-3d@3.0.9 esbuild@0.28.2
echo 'export { forceSimulation, forceManyBody, forceLink, forceX, forceY, forceZ } from "d3-force-3d";' > layout.mjs
npx esbuild entry.mjs --bundle --minify --format=esm --target=es2022 --legal-comments=none --metafile=a.json --outfile="$here/force-graph-3d.min.mjs"
npx esbuild layout.mjs --bundle --minify --format=iife --global-name=d3 --target=es2022 --legal-comments=none --metafile=b.json --outfile="$here/d3-force-3d.min.js"
# Every bundled package's licence, in one file.
node -e '
const fs = require("fs"), names = new Set();
for (const f of ["a.json", "b.json"]) for (const p of Object.keys(JSON.parse(fs.readFileSync(f)).inputs)) {
  const m = p.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/); if (m) names.add(m[1]);
}
const out = [...names].sort().map((n) => {
  const dir = "node_modules/" + n, p = JSON.parse(fs.readFileSync(dir + "/package.json")), file = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  return `${p.name} ${p.version} (${p.license})\n\n` + (file ? fs.readFileSync(dir + "/" + file, "utf8").trim() : "No licence file in the package.");
});
fs.writeFileSync(process.argv[1], out.join("\n\n" + "-".repeat(72) + "\n\n") + "\n");
' "$here/LICENSES.txt"
