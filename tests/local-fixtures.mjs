import {assertRegressionLease} from './regression-lease.mjs';
await assertRegressionLease();
import assert from "node:assert/strict";
import {regressionTarget} from '../scripts/mysql/regression-target.mjs';
import {readMarker,runPaths} from './isolated/run-store.mjs';

export function assertLocal(base) {
  if (["http://localhost:3100", "http://localhost:3101"].includes(base)) return;
  const target=regressionTarget();
  assert.ok(target.disposable&&process.env.AIGC_TEST_RUN===target.run,'Only a leased disposable run may select another HTTP port');
  const marker=readMarker(runPaths(undefined,target.run),target.run);
  assert.ok(marker.app?.pid&&marker.app.port>=1024,'Disposable HTTP server must be recorded by its owner');
  assert.equal(base,`http://localhost:${marker.app.port}`,'Only the recorded disposable HTTP server is allowed');
}

// Fixtures use the real password-change flow, never an authentication bypass.
export async function loginSeed(base, email) {
  assertLocal(base);
  const updatedPassword = `Local-Fixture-${email.split("@")[0]}-7!`;
  const signIn = password => fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  let response = await signIn(updatedPassword);
  if (response.status === 401) response = await signIn("lifewood-demo");
  assert.equal(response.status, 200, `Local fixture sign-in failed (${response.status})`);
  let cookie = response.headers.get("set-cookie").split(";")[0];
  const { account } = await response.json();
  if (account.mustChangePassword) {
    const denied = await fetch(`${base}/api/platform`, { headers: { cookie } });
    assert.equal(denied.status, 403, "Business reads must require password rotation");
    const changed = await fetch(`${base}/api/session`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ currentPassword: "lifewood-demo", newPassword: updatedPassword }) });
    assert.equal(changed.status, 200, "Seed password change failed");
    response = await signIn(updatedPassword);
    assert.equal(response.status, 200);
    cookie = response.headers.get("set-cookie").split(";")[0];
  }
  return cookie;
}
