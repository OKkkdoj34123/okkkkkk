import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = path.join(root, "src");
const publicRoot = path.join(root, "public");
const assetPattern = /["'`]\/(?:icons|team|fish|box)\/[^"'`?#]+["'`]/g;
const rootAssetPattern =
  /["'`]\/(?!\/)[^"'`?#\s]+\.(?:png|jpe?g|svg|gif|webp|ico|json)["'`]/g;

function collectFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory()
      ? collectFiles(file)
      : /\.(?:js|ts|vue|scss|css)$/.test(entry.name)
        ? [file]
        : [];
  });
}

test("all referenced public assets exist", () => {
  const missing = [];
  for (const file of collectFiles(sourceRoot)) {
    if (file.endsWith(`${path.sep}assetPath.js`)) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(assetPattern)) {
      const asset = match[0].slice(1, -1).slice(1);
      if (!existsSync(path.join(publicRoot, asset))) {
        missing.push(`${path.relative(root, file)} -> ${match[0]}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("vue templates resolve every root asset through the base-aware helper", () => {
  const direct = [];
  for (const file of collectFiles(sourceRoot).filter((name) =>
    name.endsWith(".vue"),
  )) {
    const source = readFileSync(file, "utf8");
    const start = source.indexOf("<template");
    const end = source.lastIndexOf("</template>");
    if (start < 0 || end < 0) continue;
    const template = source.slice(start, end);
    for (const match of template.matchAll(rootAssetPattern)) {
      const before = template.slice(Math.max(0, match.index - 40), match.index);
      if (!/\$assetUrl\(\s*$/.test(before)) {
        direct.push(`${path.relative(root, file)} -> ${match[0]}`);
      }
    }
  }
  assert.deepEqual(direct, []);
  assert.match(
    readFileSync(path.join(root, "src/main.js"), "utf8"),
    /globalProperties\.\$assetUrl\s*=\s*assetUrl/,
  );
});

test("entry pages reference existing favicons", () => {
  const references = [
    ["index.html", "icons/xiaoyugan.png"],
    ["public/game/index.html", "icons/xiaoyugan.png"],
    ["public/game/multi-game.html", "icons/xiaoyugan.png"],
  ];
  for (const [file, asset] of references) {
    const source = readFileSync(path.join(root, file), "utf8");
    assert.match(source, new RegExp(asset.replace("/", "\\/")));
    assert.equal(existsSync(path.join(publicRoot, asset)), true, asset);
  }
});
