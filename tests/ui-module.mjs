import { readFile, writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { createHash } from "node:crypto";
import { resolve, join, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import ts from "typescript";
const require = createRequire(import.meta.url);
const cache = new Map();
let owned;
function directory() {
  if (owned) return owned;
  const repository = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const temporary = resolve(repository, 'tmp');
  mkdirSync(temporary, {recursive: true});
  if (!realpathSync(temporary).startsWith(repository + sep)) throw Error('UI fixture directory outside repository');
  owned = mkdtempSync(join(temporary, 'ui-module-'));
  process.once('exit', () => {
    const target = realpathSync(owned);
    if (!target.startsWith(temporary + sep) || !target.split(sep).at(-1).startsWith('ui-module-')) throw Error('Unexpected UI fixture cleanup target');
    rmSync(target, {recursive: true, force: true});
  });
  return owned;
}
/** Flat temporary modules preserve import identity without recursively embedding dependency graphs. */
export async function uiModule(url, expose = []) {
  const cacheKey = url.href + expose.join(",");
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const pending = (async () => {
    let source = ts.transpileModule(await readFile(url, "utf8") + (expose.length ? `\nexport { ${expose.join(", ")} };` : ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    for (const match of [...source.matchAll(/\bfrom\s+(["'])([^"']+)\1/g)]) {
      let dependency;
      if (match[2].startsWith(".")) {
        for (const ext of (/\.[cm]?[jt]sx?$/.test(match[2]) ? [""] : [".ts", ".tsx"])) {
          const candidate = new URL(match[2] + ext, url);
          try { await readFile(candidate); dependency = await uiModule(candidate); break; } catch (error) { if (error.code !== "ENOENT") throw error; }
        }
        if (!dependency) throw Error(`Missing module ${match[2]}`);
      } else dependency = isBuiltin(match[2]) ? match[2] : pathToFileURL(require.resolve(match[2])).href;
      source = source.replace(match[0], `from ${JSON.stringify(dependency)}`);
    }
    const target = join(directory(), createHash('sha256').update(cacheKey).digest('hex') + '.mjs');
    await writeFile(target, source + `\n//# sourceURL=${url.pathname}?isolated-test`);
    return pathToFileURL(target).href;
  })();
  cache.set(cacheKey, pending);
  return pending;
}
