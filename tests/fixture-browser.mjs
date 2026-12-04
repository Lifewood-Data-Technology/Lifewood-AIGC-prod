// Test-only browser-cookie/header adapter. Never loaded by the application.
import { randomBytes, randomUUID } from "node:crypto";
import {auditDirectUpload,installAuditStorageTransport} from './audit-direct-client.mjs';
import {diagnosticFetch} from './fetch-diagnostics.mjs';
import {attachFixtureTabProof} from './fixture-request-policy.mjs';
const originalFetch = diagnosticFetch(globalThis.fetch);
if(process.env.LIFEWOOD_ENV==='audit')installAuditStorageTransport(originalFetch);
const sessions = new Map();
const proofs = new Map();
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.pathname.startsWith("/api/")) return originalFetch(input, init);
  // The development Worker serializes several expensive first-sign-in KDFs.
  // Keep a bounded fixture timeout without overriding explicit latency tests.
  init = { ...init, signal: init.signal || AbortSignal.timeout(120000) };
  const wireFetch = async (target, options) => {
    try { return await originalFetch(target, options); }
    catch (cause) { throw new Error(`Fixture request failed: ${options.method || "GET"} ${url.pathname}`, { cause }); }
  };
  const startedAt = Date.now();
  if (process.env.AIGC_TEST_TRACE === "true") console.log(`FIXTURE_REQUEST ${init.method || "GET"} ${url.pathname}`);
  const headers = new Headers(init.headers);
  const explicitProof = headers.has("x-lifewood-tab");
  let identity;
  if (url.pathname === "/api/session" && init.method === "POST" && !explicitProof) {
    let body;
    try { body = JSON.parse(init.body); } catch { return originalFetch(input, init); }
    identity = url.origin + ":" + body.email;
    const old = sessions.get(identity);
    if (old && !headers.has("cookie")) headers.set("cookie", old.cookie);
    headers.set("x-lifewood-tab", old?.proof || randomBytes(32).toString("hex"));
  } else {
    attachFixtureTabProof(url,init.method||'GET',headers,proofs);
  }
  if (url.pathname === "/api/workflow" && init.method === "POST" && !headers.has("x-lifewood-submission")) headers.set("x-lifewood-submission", randomUUID());
  if(process.env.LIFEWOOD_ENV==='audit'&&init.method==='POST'&&init.body instanceof FormData&&['/api/files','/api/request-documents','/api/production-workspace'].includes(url.pathname)){
    return auditDirectUpload(url.pathname,init.body,(path,options={})=>{
      const controlHeaders=new Headers(options.headers);
      for(const name of ['cookie','x-lifewood-tab'])if(headers.has(name))controlHeaders.set(name,headers.get(name));
      return globalThis.fetch(new URL(path,url.origin),{...options,headers:controlHeaders});
    },init.signal);
  }
  let preparedCookie, preparedSetCookie;
  if(identity) {
    const prepared=await wireFetch(input,{method:"PUT",headers,signal:init.signal});
    if(!prepared.ok)return prepared;
    preparedSetCookie=prepared.headers.get("set-cookie");
    preparedCookie=preparedSetCookie?.split(";",1)[0] || headers.get("cookie");
    if(preparedCookie)headers.set("cookie",preparedCookie);
  }
  let response = await wireFetch(input, { ...init, headers });
  if (process.env.AIGC_TEST_TRACE === "true") console.log(`FIXTURE_RESPONSE ${response.status} ${url.pathname} ${Date.now()-startedAt}ms`);
  // Legacy fixture callers read the cookie from the combined sign-in helper.
  // The actual POST no longer sets it; it was delivered by PUT above. Raw
  // protocol tests use originalFetch and verify the real response separately.
  if(response.ok && preparedCookie) {
    const combinedHeaders=new Headers(response.headers);combinedHeaders.set("set-cookie",preparedSetCookie || preparedCookie);
    response=new Response(await response.arrayBuffer(),{status:response.status,headers:combinedHeaders});
  }
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (response.ok && cookie && headers.get("x-lifewood-tab")) {
    proofs.set(cookie, headers.get("x-lifewood-tab"));
    if (identity) sessions.set(identity, { cookie, proof: headers.get("x-lifewood-tab") });
  }
  if (response.ok && init.method === "DELETE" && url.pathname === "/api/session") {
    for (const [key, session] of sessions) if (session.cookie === headers.get("cookie")) sessions.delete(key);
  }
  return response;
};
export { originalFetch };
