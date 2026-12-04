/**
 * Run directories of disposable isolated runs: os.tmpdir()/lifewood-isolated/<run>/ (outside the repository).
 * Every file is written with mode 0600 and directories with 0700. On Windows the mode bits are advisory;
 * the per-user temp directory ACL is the effective protection there.
 */
import {lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {tmpdir} from 'node:os';

export const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const MARKER_KIND = 'lifewood-isolated-run';
export const defaultRoot = () => join(tmpdir(), 'lifewood-isolated');

export class IsolatedRunError extends Error {
 constructor(code, message) { super(`${code}: ${message}`); this.code = code; }
}
export const fail = (code, message) => { throw new IsolatedRunError(code, message); };

export function assertRunId(run) {
 if (typeof run !== 'string' || !RUN_ID.test(run)) fail('RUN_ID_INVALID', 'a UUID v4 run id is required');
 return run;
}

export function runPaths(root, run) {
 assertRunId(run);
 const base = resolve(root || defaultRoot()), dir = join(base, run);
 if (dirname(dir) !== base || basename(dir) !== run) fail('RUN_DIR_OUTSIDE_ROOT', 'run directory must be a direct child of the run root');
 return {root: base, dir, marker: join(dir, 'marker.json'), secrets: join(dir, 'secrets.json'), env: join(dir, 'isolated-audit.env'),
  ca: join(dir, 'ca.pem'), tls: join(dir, 'tls'), egress: join(dir, 'egress.log'), appLog: join(dir, 'app-server.log'),
  regressionMarker: join(dir, 'regression-run.json')};
}

const posixOwnerCheck = (path, stats) => {
 if (process.platform === 'win32') return;
 if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) fail('RUN_FILE_FOREIGN_OWNER', `${basename(path)} is not owned by this user`);
 if ((stats.mode & 0o077) !== 0) fail('RUN_FILE_MODE', `${basename(path)} must not be group/world accessible`);
};

/** Writes atomically with 0600. Refuses to follow a symbolic link at the destination. */
export function writePrivate(path, content) {
 if (existsSync(path) && lstatSync(path).isSymbolicLink()) fail('RUN_FILE_SYMLINK', `${basename(path)} is a symbolic link`);
 const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
 writeFileSync(temporary, content, {mode: 0o600, flag: 'wx'});
 renameSync(temporary, path);
}

export function readPrivate(path) {
 let stats;
 try { stats = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') fail('RUN_FILE_MISSING', `${basename(path)} is missing`); throw error; }
 if (!stats.isFile()) fail('RUN_FILE_NOT_REGULAR', `${basename(path)} is not a regular file`);
 posixOwnerCheck(path, stats);
 return readFileSync(path, 'utf8');
}

export function createRunDir(paths) {
 mkdirSync(paths.root, {recursive: true, mode: 0o700});
 const rootStats = lstatSync(paths.root);
 if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) fail('RUN_ROOT_INVALID', 'run root is not a plain directory');
 mkdirSync(paths.dir, {mode: 0o700}); // Fails if it already exists: a run id is never reused.
}

/** Reads and validates the marker of `run`. Throws without side effects on any mismatch. */
export function readMarker(paths, run) {
 let stats;
 try { stats = lstatSync(paths.dir); } catch (error) { if (error.code === 'ENOENT') fail('RUN_MARKER_MISSING', 'no run directory for this run id'); throw error; }
 if (!stats.isDirectory() || stats.isSymbolicLink()) fail('RUN_DIR_INVALID', 'run directory is not a plain directory');
 posixOwnerCheck(paths.dir, stats);
 let text;
 try { text = readPrivate(paths.marker); } catch (error) { if (error.code === 'RUN_FILE_MISSING') fail('RUN_MARKER_MISSING', 'marker.json is missing'); throw error; }
 let marker;
 try { marker = JSON.parse(text); } catch { fail('RUN_MARKER_INVALID', 'marker.json is not valid JSON'); }
 if (marker?.kind !== MARKER_KIND || marker.schema !== 1) fail('RUN_MARKER_FOREIGN', 'marker.json does not describe an isolated run');
 if (marker.run !== run) fail('RUN_MARKER_FOREIGN', 'marker.json belongs to a different run');
 return marker;
}

export function writeMarker(paths, marker) { writePrivate(paths.marker, JSON.stringify(marker, null, 1)); }
export function readSecrets(paths) { return JSON.parse(readPrivate(paths.secrets)); }

export function writeDiagnostic(paths, name, details) {
 try {
  if (!existsSync(paths.dir)) return null;
  const file = join(paths.dir, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(details, null, 1), {mode: 0o600, flag: 'wx'});
  return file;
 } catch { return null; }
}

/** Removes exactly one run directory after checking it is the direct child of the run root. */
export function removeRunDir(paths, run) {
 assertRunId(run);
 const resolved = resolve(paths.dir);
 if (!resolved.startsWith(paths.root + sep) || basename(resolved) !== run) fail('RUN_DIR_OUTSIDE_ROOT', 'refusing to remove an unexpected path');
 const stats = lstatSync(resolved);
 if (!stats.isDirectory() || stats.isSymbolicLink()) fail('RUN_DIR_INVALID', 'run directory is not a plain directory');
 rmSync(resolved, {recursive: true, force: false});
}
