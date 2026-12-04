/**
 * Preload (`node --import <this file>`) for the offline isolated app server.
 * Refuses every outbound connection, DNS lookup and UDP datagram to a non-loopback destination and
 * refuses listeners on anything but loopback. Each decision is appended to LIFEWOOD_ISOLATED_EGRESS_LOG
 * as one JSON line with the destination host and port only (never payloads, headers or credentials).
 */
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import {appendFileSync} from 'node:fs';

const logFile = process.env.LIFEWOOD_ISOLATED_EGRESS_LOG;
const record = entry => {
 const line = JSON.stringify({time: new Date().toISOString(), pid: process.pid, ...entry});
 try { if (logFile) appendFileSync(logFile, line + '\n', {mode: 0o600}); else process.stderr.write('EGRESS_GUARD ' + line + '\n'); }
 catch { process.stderr.write('EGRESS_GUARD ' + line + '\n'); }
};
const loopbackName = host => {
 if (host === undefined || host === null) return false;
 const value = String(host).replace(/^\[|\]$/g, '').toLowerCase();
 if (value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
 if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
 return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
};
// Exact host:port pairs a run may reach (local-aigc storage runs: the Wasabi endpoint only). Default: none.
const allowed = new Set(String(process.env.LIFEWOOD_ISOLATED_EGRESS_ALLOW || '').split(',').map(item => item.trim().toLowerCase()).filter(item => /^[a-z0-9.-]+:\d+$/.test(item)));
const allowedHosts = new Set([...allowed].map(item => item.split(':')[0]));
const permitted = (kind, host, port) => { record({kind, host: String(host), port: port === undefined ? null : Number(port) || String(port), allowed: true}); return true; };
const refused = (kind, host, port) => {
 record({kind, host: host === undefined ? null : String(host), port: port === undefined ? null : Number(port) || String(port), allowed: false});
 const error = new Error(`EGRESS_BLOCKED: ${kind} to non-loopback destination refused by isolated egress guard`);
 error.code = 'EGRESS_BLOCKED';
 return error;
};

// Outbound TCP (http, https, tls, undici fetch, mysql2 and the AWS SDK all end here).
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
 let options = args[0];
 if (Array.isArray(options)) options = options[0];
 let host, port, path;
 if (options && typeof options === 'object') ({host, port, path} = options);
 else if (typeof options === 'string' && !/^\d+$/.test(options)) path = options;
 else { port = options; host = typeof args[1] === 'string' ? args[1] : undefined; }
 if (path === undefined) {
  const target = host ?? 'localhost';
  if (allowed.has(`${String(target).toLowerCase()}:${Number(port)}`)) permitted('connect', target, port);
  else if (!loopbackName(target)) {
   const error = refused('connect', target, port);
   process.nextTick(() => this.destroy(error));
   return this;
  }
 }
 return connect.apply(this, args);
};

// Name resolution: refuse before any resolver traffic leaves the process.
const lookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
 if (allowedHosts.has(String(hostname).toLowerCase())) permitted('lookup', hostname);
 else if (!loopbackName(hostname)) {
  const callback = rest.find(item => typeof item === 'function');
  const error = refused('lookup', hostname);
  if (callback) { process.nextTick(() => callback(error)); return {}; }
  throw error;
 }
 return lookup.call(this, hostname, ...rest);
};
const promisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
 if (allowedHosts.has(String(hostname).toLowerCase())) permitted('lookup', hostname);
 else if (!loopbackName(hostname)) throw refused('lookup', hostname);
 return promisesLookup.call(this, hostname, ...rest);
};
for (const scope of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
 for (const name of Object.getOwnPropertyNames(scope)) {
  if (!/^resolve|^reverse$/.test(name) || typeof scope[name] !== 'function') continue;
  const original = scope[name];
  scope[name] = function guardedResolve(hostname, ...rest) {
   if (loopbackName(hostname)) return original.call(this, hostname, ...rest);
   const error = refused('resolve', hostname);
   const callback = rest.find(item => typeof item === 'function');
   if (callback) { process.nextTick(() => callback(error)); return undefined; }
   if (scope === dns.promises || scope === dns.promises.Resolver.prototype) return Promise.reject(error);
   throw error;
  };
 }
}

// UDP.
const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guardedSend(...args) {
 const address = args.find((value, index) => index > 0 && typeof value === 'string');
 if (address !== undefined && !loopbackName(address)) throw refused('udp', address);
 return send.apply(this, args);
};

// Listeners: loopback or local pipe only; no wildcard (0.0.0.0 / ::) binding.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function guardedListen(...args) {
 let host, port, path;
 const first = args[0];
 if (first && typeof first === 'object' && !Array.isArray(first)) ({host, port, path} = first);
 else if (typeof first === 'string' && !/^\d+$/.test(first)) path = first;
 else { port = first; host = typeof args[1] === 'string' ? args[1] : undefined; }
 if (path === undefined) {
  if (!loopbackName(host)) {
   record({kind: 'listen', host: host ?? '(all interfaces)', port: port ?? null, allowed: false});
   throw Object.assign(new Error('LISTEN_BLOCKED: isolated server may listen on loopback only'), {code: 'LISTEN_BLOCKED'});
  }
  record({kind: 'listen', host: String(host), port: Number(port) || null, allowed: true});
 }
 return listen.apply(this, args);
};
record({kind: 'guard-installed', allowed: true});
