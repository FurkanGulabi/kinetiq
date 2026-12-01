#!/usr/bin/env node
/**
 * `npm run mcp:token`: create (or rotate) the token Kinetiq's MCP endpoint accepts.
 *
 * Generates a random token, stores only its sha256 in the rc file (`kinetiq.mcp.tokenHash` in
 * KINETIQ_RC, default ~/.kinetiqrc) and prints the `claude mcp add` command with the token. Running
 * it again replaces the hash, so the old token stops working. A running Kinetiq picks the change up
 * (the rc file is watched), no restart needed.
 *
 * Options: --port N (default KINETIQ_PORT or 8000), --print-hash (also print the hash).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : Number(process.env.KINETIQ_PORT || 8000);
const rc = path.resolve(process.env.KINETIQ_RC || path.join(os.homedir(), '.kinetiqrc'));

let config = {};
if (fs.existsSync(rc)) {
  try {
    config = JSON.parse(fs.readFileSync(rc, 'utf8'));
  } catch (err) {
    console.error(`[mcp:token] ${rc} is not valid JSON, nothing changed: ${err.message}`);
    process.exit(1);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    console.error(`[mcp:token] ${rc} does not hold a JSON object, nothing changed`);
    process.exit(1);
  }
}

const token = crypto.randomBytes(32).toString('base64url');
const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
config.kinetiq = config.kinetiq && typeof config.kinetiq === 'object' ? config.kinetiq : {};
config.kinetiq.mcp = { ...(config.kinetiq.mcp && typeof config.kinetiq.mcp === 'object' ? config.kinetiq.mcp : {}), tokenHash: hash };

const tmp = `${rc}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(config, null, 4), { mode: 0o600 });
fs.renameSync(tmp, rc);

console.log(`[mcp:token] New MCP token saved (hash only) in ${rc}. The previous token, if any, no longer works.`);
if (args.includes('--print-hash')) console.log(`[mcp:token] sha256: ${hash}`);
console.log('');
console.log('Add Kinetiq to Claude Code (run on the computer Kinetiq runs on):');
console.log('');
console.log(`  claude mcp add --transport http kinetiq http://127.0.0.1:${port}/api/kinetiq/mcp --header "Authorization: Bearer ${token}"`);
console.log('');
console.log('Then start Kinetiq with KINETIQ_MCP=read, stage or motion (see docs/MCP.md). Keep the token secret.');
