/**
 * Explicit child-process environment. Children never receive the whole parent environment:
 * only operating-system essentials, the resource variables of the selected run and named test
 * variables pass through. Proxies, NODE_OPTIONS, cloud credentials (AWS_*), DATABASE_URL and any
 * other unnamed variable are dropped.
 */
export const SYSTEM_VARIABLES = Object.freeze([
 'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'SystemDrive',
 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA',
 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ',
 'TERM', 'DISPLAY', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH',
]);
// Resource and test variables the regression entries read. Anything else must be passed explicitly.
export const TEST_VARIABLE = /^(?:LIFEWOOD_(?:ENV|ENV_FILE|EXPECT_ENV|REGRESSION_TARGET|TEST_LOCK_OWNER|SHARED_TEST_DESTRUCTIVE|AUDIT_[A-Z0-9_]+|ISOLATED_[A-Z0-9_]+|SMOKE_[A-Z0-9_]+|NATIVE_PROBE(?:_REPORT)?)|AIGC_(?:TEST_[A-Z0-9_]+|BROWSER_[A-Z0-9_]+|AUDIT_[A-Z0-9_]+|CLEANUP_STAGE|MYSQL_TEST_PORT|MYSQL_RELEASE_PORT|MAX_PROJECT_TEST|DISPOSABLE_PASSWORD)|MYSQL_[A-Z0-9_]+|WASABI_[A-Z0-9_]+|UPLOAD_[A-Z0-9_]+|FILE_TRANSFER_MODE|MFA_ENCRYPTION_KEY|ZHIPU_API_KEY|NODE_ENV|PORT)$/;

/** Build a child environment. `extra` values win; `undefined` in extra removes a variable. */
export function childEnv(extra = {}, source = process.env, {test = true} = {}) {
 const env = {};
 for (const key of SYSTEM_VARIABLES) if (source[key] !== undefined) env[key] = source[key];
 if (test) for (const [key, value] of Object.entries(source)) if (TEST_VARIABLE.test(key) && value !== undefined) env[key] = value;
 for (const [key, value] of Object.entries(extra)) {
  if (value === undefined) delete env[key];
  else env[key] = String(value);
 }
 return env;
}
