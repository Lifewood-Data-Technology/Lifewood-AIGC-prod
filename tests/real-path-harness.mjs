// Runs real application entry points with isolated dependencies (an in-memory database, a recording
// storage fake). Only modules named in `stubs` are replaced; every other import is the real source.
import { readFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { uiModule } from "./ui-module.mjs";

const require = createRequire(import.meta.url);
const dataUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;

/** Imports `url`; any dependency whose path ends with a key of `stubs` gets that module source instead. */
export async function loadWithStubs(url, stubs) {
  const stubUrls = Object.fromEntries(Object.entries(stubs).map(([suffix, source]) => [suffix, dataUrl(source)]));
  const cache = new Map();
  const stubFor = target => Object.entries(stubUrls).find(([suffix]) => target.pathname.endsWith(`/${suffix}`))?.[1];
  const load = async target => {
    const stub = stubFor(target);
    if (stub) return stub;
    if (cache.has(target.href)) return cache.get(target.href);
    const pending = (async () => {
      let source = ts.transpileModule(await readFile(target, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
      // Dynamic imports of stubbed relative modules are redirected as well.
      for (const match of [...source.matchAll(/import\((["'])(\.[^"']+)\1\)/g)]) {
        const redirected = stubFor(new URL(`${match[2]}.ts`, target));
        if (redirected) source = source.replace(match[0], `import(${JSON.stringify(redirected)})`);
      }
      for (const match of [...source.matchAll(/\bfrom\s+(["'])([^"']+)\1/g)]) {
        let dependency;
        if (match[2].startsWith(".")) {
          for (const ext of /\.tsx?$/.test(match[2]) ? [""] : [".ts", ".tsx"]) {
            const candidate = new URL(match[2] + ext, target);
            const stub = stubFor(candidate);
            if (stub) { dependency = stub; break; }
            try { await readFile(candidate); dependency = await load(candidate); break; } catch (error) { if (error.code !== "ENOENT") throw error; }
          }
          if (!dependency) throw Error(`Missing module ${match[2]}`);
        } else dependency = isBuiltin(match[2]) ? match[2] : pathToFileURL(require.resolve(match[2])).href;
        source = source.replace(match[0], `from ${JSON.stringify(dependency)}`);
      }
      return dataUrl(source);
    })();
    cache.set(target.href, pending);
    return pending;
  };
  return import(await load(url));
}

const backendSource = await readFile(new URL("../db/backend.ts", import.meta.url), "utf8");
const backendAst = ts.createSourceFile("backend.ts", backendSource, ts.ScriptTarget.Latest, true);
/** Real backend.ts functions by name; everything they reference must be another listed name or a dep. */
export function compileBackend(names, deps) {
  const wanted = new Set(names);
  const name = node => ts.isFunctionDeclaration(node) ? node.name?.text : ts.isVariableStatement(node) ? node.declarationList.declarations[0]?.name?.getText(backendAst) : "";
  const selected = backendAst.statements.filter(node => wanted.has(name(node)));
  const missing = names.filter(item => !selected.some(node => name(node) === item));
  if (missing.length) throw Error(`backend.ts no longer defines: ${missing.join(", ")}`);
  const compiled = ts.transpileModule(selected.map(node => node.getText(backendAst).replace(/^export\s+/, "")).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(deps), `${compiled}\nreturn {${names.join(",")}};`)(...Object.values(deps));
}

/** The modules backend.ts imports for the authorization and file-deletion functions used here. */
export async function backendRuntime() {
  const runtime = {};
  for (const path of ["../db/audit-write.ts", "../db/admin-directory-store.ts", "../lib/admin-capability-bridge.ts", "../lib/account-management.ts", "../db/business-visibility.ts", "../db/customer-access.ts", "../db/file-integrity.ts", "../db/file-deletion-guard.ts", "../db/mutation-guard.ts", "../lib/security-controls.ts", "../lib/task-file-access.ts", "../lib/employee-workflow.ts"])
    Object.assign(runtime, await import(await uiModule(new URL(path, import.meta.url))));
  return runtime;
}
