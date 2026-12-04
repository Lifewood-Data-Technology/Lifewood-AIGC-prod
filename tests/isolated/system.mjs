/** Docker, process and port helpers for disposable isolated runs. No network access beyond loopback. */
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import net from 'node:net';
import {fail} from './run-store.mjs';

const exec = promisify(execFile);
export const IMAGE = 'container-registry.oracle.com/mysql/community-server:8.4.13';
export const RUN_LABEL = 'lifewood.isolated-run';
export const PURPOSE_LABEL = 'lifewood.isolated-purpose';
export const PURPOSE = 'disposable-regression-mysql';
// Ports of existing local services and of the shared runner. A disposable run never uses them.
export const FORBIDDEN_PORTS = Object.freeze([3000, 3002, 3003, 3100, 3101, 3114, 3115, 3306, 3307, 3443, 5432]);

/** Real docker CLI. `input` is written to stdin (used to place TLS files into the container's tmpfs). */
export async function docker(args, {input, timeout = 120000} = {}) {
 if (args[0] === 'pull' || args.includes('--pull')) fail('DOCKER_PULL_FORBIDDEN', 'images are never pulled');
 if (input === undefined) return (await exec('docker', args, {windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout})).stdout.trim();
 return new Promise((resolve, reject) => {
  const child = spawn('docker', args, {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  let stdout = '', stderr = '';
  const timer = setTimeout(() => child.kill(), timeout);
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('exit', code => {
   clearTimeout(timer);
   if (code === 0) resolve(stdout.trim());
   else reject(Object.assign(new Error(`docker ${args[0]} failed (${code}): ${stderr.trim().slice(0, 300)}`), {code: 'DOCKER_FAILED'}));
  });
  child.stdin.end(input);
 });
}

/** `docker inspect` of one container, or null when it does not exist. */
export async function inspectContainer(run, id) {
 try { return JSON.parse(await run(['container', 'inspect', id]))[0] ?? null; }
 catch (error) { if (/No such (container|object)/i.test(String(error.stderr || error.message))) return null; throw error; }
}

export async function freePort(exclude = []) {
 for (let attempt = 0; attempt < 20; attempt++) {
  const port = await new Promise((resolve, reject) => {
   const server = net.createServer();
   server.once('error', reject);
   server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); });
  });
  if (!FORBIDDEN_PORTS.includes(port) && !exclude.includes(port)) return port;
 }
 fail('PORT_UNAVAILABLE', 'no free loopback port found');
}

export async function assertPortFree(port) {
 if (FORBIDDEN_PORTS.includes(port)) fail('PORT_FORBIDDEN', `port ${port} belongs to an existing service or the shared runner`);
 await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', () => reject(Object.assign(new Error(`PORT_BUSY: ${port} is in use`), {code: 'PORT_BUSY'})));
  probe.listen(port, '127.0.0.1', () => probe.close(resolve));
 });
}

export function pidAlive(pid) {
 if (!Number.isInteger(pid) || pid <= 0) return false;
 try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Command line and start time of a live process, or null. Used to prove a pid is the recorded child. */
export async function processInfo(pid) {
 if (!pidAlive(pid)) return null;
 if (process.platform === 'win32') {
  const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'; if($p){[pscustomobject]@{commandLine=$p.CommandLine;created=$p.CreationDate.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress}`;
  const {stdout} = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 30000});
  return stdout.trim() ? JSON.parse(stdout) : null;
 }
 try {
  const {stdout} = await exec('ps', ['-o', 'lstart=', '-o', 'args=', '-p', String(pid)], {timeout: 10000});
  const line = stdout.trim();
  if (!line) return null;
  return {created: new Date(line.slice(0, 24)).toISOString(), commandLine: line.slice(24).trim()};
 } catch { return null; }
}

/** Local TCP listening addresses of a process. */
export async function listeningAddresses(pid) {
 if (process.platform === 'win32') {
  const lines = [];
  for (const protocol of ['TCP', 'TCPv6']) lines.push(...(await exec('netstat', ['-ano', '-p', protocol], {windowsHide: true, timeout: 30000})).stdout.split(/\r?\n/));
  return lines.map(line => line.trim().split(/\s+/)).filter(cols => cols.length >= 5 && cols[3] === 'LISTENING' && Number(cols[4]) === pid).map(cols => cols[1]);
 }
 const {stdout} = await exec('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], {timeout: 10000}).catch(() => ({stdout: ''}));
 return stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
}
export const loopbackAddress = address => /^127\.\d+\.\d+\.\d+:\d+$/.test(address) || /^\[::1\]:\d+$/.test(address);

export function opensslBinary() {
 const candidates = [process.env.OPENSSL_BIN, 'D:\\dev\\Git\\mingw64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'].filter(Boolean);
 return candidates.find(path => existsSync(path)) || 'openssl';
}
export async function openssl(args, cwd) {
 await exec(opensslBinary(), args, {cwd, windowsHide: true, timeout: 60000});
}
