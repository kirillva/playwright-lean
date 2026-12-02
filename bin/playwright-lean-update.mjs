#!/usr/bin/env node
/**
 * Update the operator's install of Playwright-Lean from a release tag.
 *
 * The client (OpenCode) runs the MCP server from an install directory, not from
 * a source checkout, so an update is a checkout of a release tag plus the
 * dependencies that tag needs. The rules are the same as for the sibling
 * passbolt-mcp updater:
 *
 *   - only tags `vX.Y.Z` count, and only when the newest one sits on the head
 *     of the release branch — a tag elsewhere would install an untested commit;
 *   - the candidate is verified the way the client starts it: the MCP server is
 *     spawned and must answer `initialize` and `tools/list` with the core tools;
 *   - the client configuration is backed up before it is touched, and a failed
 *     candidate rolls the install back to the previously running tag;
 *   - the default run says nothing when there is nothing to do, so a timer can
 *     call it every day.
 *
 *   node bin/playwright-lean-update.mjs            install the newest tag
 *   node bin/playwright-lean-update.mjs --check    show what would be installed
 *   node bin/playwright-lean-update.mjs --force    reinstall the current tag
 *
 * Environment: PW_LEAN_UPDATE_SOURCE (fork URL or a local clone), PW_LEAN_STATE,
 * PW_LEAN_INSTALL_DIR, PW_LEAN_CLIENT_CONFIG, PW_LEAN_RELEASE_BRANCH.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE = process.env.PW_LEAN_UPDATE_SOURCE || 'https://github.com/kirillva/playwright-lean';
const RELEASE_BRANCH = process.env.PW_LEAN_RELEASE_BRANCH || 'main';
const STATE_DIR = process.env.PW_LEAN_STATE || path.join(os.homedir(), '.config/playwright-lean');
const INSTALL_DIR =
  process.env.PW_LEAN_INSTALL_DIR || path.join(os.homedir(), '.local/share/opencode/tools/pw-lean');
const CLIENT_CONFIG =
  process.env.PW_LEAN_CLIENT_CONFIG || path.join(os.homedir(), '.config/opencode/opencode.jsonc');
const MANIFEST = path.join(STATE_DIR, 'install.json');
const LOG_FILE = path.join(STATE_DIR, 'update.log');
const KEEP_BACKUPS = 5;
const ENTRY = 'bin/playwright-lean-mcp.mjs';
const CORE_TOOLS = [
  'playwright-lean_enable_group',
  'playwright-lean_run',
  'playwright-lean_diagnose',
  'playwright-lean_verify',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
];

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(message);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(LOG_FILE, `${line}\n`, { mode: 0o600 });
  } catch {
    // A log that cannot be written must not fail an update.
  }
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 900_000, ...options });
}

function git(args, options = {}) {
  const result = run('git', args, options);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout || '';
}

function tagParts(tag) {
  return tag
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareTags(left, right) {
  const a = tagParts(left);
  const b = tagParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function listTags() {
  const output = git(['ls-remote', '--tags', SOURCE]);
  const peeled = new Map();
  const raw = new Map();
  for (const line of output.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref) continue;
    const match = /^refs\/tags\/(v\d+(?:\.\d+){1,3})(\^\{\})?$/.exec(ref);
    if (!match) continue;
    // An annotated tag lists both the tag object and its peeled commit; the
    // commit is what a checkout installs, so it wins.
    (match[2] ? peeled : raw).set(match[1], sha);
  }
  return [...new Set([...raw.keys(), ...peeled.keys()])]
    .map((tag) => ({ tag, sha: peeled.get(tag) || raw.get(tag) }))
    .sort((left, right) => compareTags(left.tag, right.tag));
}

function branchHead() {
  const output = git(['ls-remote', SOURCE, `refs/heads/${RELEASE_BRANCH}`]).trim();
  return output.split(/\s+/)[0] || '';
}

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  } catch {
    return {};
  }
}

function writeManifest(manifest) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const temporary = `${MANIFEST}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, MANIFEST);
}

function backup(message) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const directory = path.join(STATE_DIR, 'backups', stamp);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [name, file] of [
    ['install.json', MANIFEST],
    ['opencode.jsonc', CLIENT_CONFIG],
  ]) {
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(directory, name));
  }
  const backups = path
    .join(STATE_DIR, 'backups')
    .concat('/');
  const entries = fs
    .readdirSync(backups, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const stale of entries.slice(0, Math.max(0, entries.length - KEEP_BACKUPS))) {
    fs.rmSync(path.join(backups, stale), { recursive: true, force: true });
  }
  log(`state backed up to ${directory} (${message})`);
}

function fetchSource() {
  const checkout = path.join(INSTALL_DIR, '.git');
  if (!fs.existsSync(checkout)) {
    fs.mkdirSync(path.dirname(INSTALL_DIR), { recursive: true });
    if (fs.existsSync(INSTALL_DIR)) fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
    git(['clone', '--quiet', '--no-checkout', SOURCE, INSTALL_DIR]);
    return;
  }
  git(['-C', INSTALL_DIR, 'remote', 'set-url', 'origin', SOURCE]);
  git(['-C', INSTALL_DIR, 'fetch', '--quiet', '--force', '--tags', 'origin']);
}

/**
 * Check out a tag that is already in the install directory and install what it
 * needs. Rollback uses this path on purpose: a broken source must not stand
 * between the operator and the tag that used to work.
 */
function checkoutTag(tag) {
  git(['-C', INSTALL_DIR, '-c', 'advice.detachedHead=false', 'checkout', '--force', tag]);
  const install = run('npm', ['ci', '--no-audit', '--no-fund', '--omit=dev'], { cwd: INSTALL_DIR });
  if (install.status !== 0) {
    throw new Error(`npm ci failed: ${(install.stderr || '').trim().slice(0, 400)}`);
  }
  // A tag may bump Playwright, which wants the browser build it pins. The
  // command is a no-op when that build is already in the cache.
  const browser = run(path.join(INSTALL_DIR, 'node_modules', '.bin', 'playwright'), ['install', 'chromium'], {
    cwd: INSTALL_DIR,
  });
  if (browser.status !== 0) {
    throw new Error(`playwright install chromium failed: ${(browser.stderr || '').trim().slice(0, 400)}`);
  }
}

function installTag(tag) {
  fetchSource();
  checkoutTag(tag);
}

/** Start the candidate exactly as the client does and require the core tool set. */
function verifyInstall() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(INSTALL_DIR, ENTRY)], {
      cwd: INSTALL_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: 'MCP handshake timed out' }), 60_000);
    child.on('error', (error) => finish({ ok: false, detail: error.message }));
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const lines = stdout.split('\n').filter((line) => line.trim().startsWith('{'));
      if (lines.length < 2) return;
      let initialized;
      let tools;
      for (const line of lines.slice(0, 2)) {
        try {
          const message = JSON.parse(line);
          if (message.id === 1) initialized = message;
          if (message.id === 2) tools = message;
        } catch {
          return finish({ ok: false, detail: 'MCP server wrote a non-JSON line' });
        }
      }
      if (!initialized || !tools) return;
      if (initialized.result?.serverInfo?.name !== 'playwright-lean-mcp') {
        return finish({ ok: false, detail: 'unexpected serverInfo' });
      }
      const names = (tools.result?.tools || []).map((tool) => tool.name);
      const missing = CORE_TOOLS.filter((tool) => !names.includes(tool));
      if (missing.length) return finish({ ok: false, detail: `missing tools: ${missing.join(', ')}` });
      return finish({ ok: true, detail: `${names.length} tools` });
    });
    child.on('exit', () => {
      if (!settled) finish({ ok: false, detail: `server exited early: ${stderr.trim().slice(0, 200)}` });
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'updater', version: '1' } },
      })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  });
}

function clientEntryTarget() {
  const home = os.homedir();
  if (INSTALL_DIR.startsWith(`${home}${path.sep}`)) {
    return `{env:HOME}${INSTALL_DIR.slice(home.length)}/${ENTRY}`;
  }
  return `${INSTALL_DIR}/${ENTRY}`;
}

/**
 * Point the client at this install and stamp the tag into the same block.
 *
 * The stamp is what makes the client reload the server: OpenCode watches the
 * configuration file, and the command path alone does not change between
 * releases.
 */
function patchClientConfig(tag) {
  let text;
  try {
    text = fs.readFileSync(CLIENT_CONFIG, 'utf8');
  } catch {
    return { ok: false, detail: `client configuration ${CLIENT_CONFIG} is not readable` };
  }
  const target = clientEntryTarget();
  const paths = [...text.matchAll(/"([^"\n]*\/bin\/playwright-lean-mcp\.mjs)"/g)];
  if (paths.length !== 1) {
    return { ok: false, detail: `expected one playwright-lean command path, found ${paths.length}` };
  }
  let patched = text.replace(paths[0][0], JSON.stringify(target));
  const stamps = [...patched.matchAll(/\/\/\s*playwright-lean tag:\s*v[0-9.]+/g)];
  if (stamps.length > 1) {
    return { ok: false, detail: `expected at most one tag stamp, found ${stamps.length}` };
  }
  if (stamps.length === 1) {
    patched = patched.replace(stamps[0][0], `// playwright-lean tag: ${tag}`);
  } else {
    // No stamp yet: add it right after the server name so it survives edits of
    // the command list and stays unique for the next run.
    patched = patched.replace(/"playwright-lean":\s*\{/, `"playwright-lean": {\n        // playwright-lean tag: ${tag}`);
  }
  if (patched !== text) fs.writeFileSync(CLIENT_CONFIG, patched);
  return { ok: true, detail: target };
}

function installedTagFacts() {
  const manifest = readManifest();
  const tag = manifest.tag || '';
  let sha = manifest.sha || '';
  if (!sha && fs.existsSync(path.join(INSTALL_DIR, '.git'))) {
    const head = run('git', ['-C', INSTALL_DIR, 'rev-parse', 'HEAD']);
    sha = head.status === 0 ? head.stdout.trim() : '';
  }
  return { tag, sha, manifest };
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const force = args.includes('--force');
  const unknown = args.filter((arg) => !['--check', '--force'].includes(arg));
  if (unknown.length) {
    console.error(`unknown argument: ${unknown[0]} (expected --check or --force)`);
    return 2;
  }

  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  let tags;
  let head;
  try {
    tags = listTags();
    head = branchHead();
  } catch (error) {
    log(`cannot read tags from ${SOURCE}: ${error.message} — staying on the current install`);
    return 1;
  }
  if (!tags.length) {
    log(`no release tags on ${SOURCE} — nothing to install yet`);
    return 0;
  }
  if (!head) {
    log(`cannot read the head of ${RELEASE_BRANCH} on ${SOURCE} — staying on the current install`);
    return 1;
  }
  const latest = tags[tags.length - 1];
  if (latest.sha !== head) {
    log(`tag ${latest.tag} (${latest.sha.slice(0, 8)}) is not the head of ${RELEASE_BRANCH} (${head.slice(0, 8)}) — skipping`);
    return 1;
  }

  const installed = installedTagFacts();
  const upToDate = installed.tag === latest.tag;

  if (check) {
    console.log(`source: ${SOURCE} (${RELEASE_BRANCH} @ ${head.slice(0, 8)})`);
    console.log(`newest tag: ${latest.tag} (${latest.sha.slice(0, 8)})`);
    console.log(`installed: ${installed.tag || 'nothing'}${installed.sha ? ` (${installed.sha.slice(0, 8)})` : ''}`);
    console.log(`install dir: ${INSTALL_DIR}`);
    console.log(`client config: ${CLIENT_CONFIG} (${clientEntryTarget()})`);
    console.log(upToDate ? 'update not needed' : `would install: ${latest.tag}`);
    return 0;
  }

  if (upToDate && !force) return 0;

  backup(`before ${latest.tag}`);
  log(`installing ${latest.tag} (${latest.sha.slice(0, 8)}), was ${installed.tag || 'nothing'}`);

  const rollback = () => {
    if (!installed.tag) return false;
    log(`rolling back to ${installed.tag}`);
    try {
      const previousSource = installed.manifest.source;
      if (previousSource && previousSource !== SOURCE) {
        git(['-C', INSTALL_DIR, 'remote', 'set-url', 'origin', previousSource]);
        log(`source restored to ${previousSource}`);
      }
      checkoutTag(installed.tag);
      return true;
    } catch (error) {
      log(`rollback failed: ${error.message}`);
      return false;
    }
  };

  try {
    installTag(latest.tag);
  } catch (error) {
    log(`install failed: ${error.message}`);
    rollback();
    return 1;
  }

  return verifyInstall().then((verification) => {
    if (!verification.ok) {
      log(`candidate ${latest.tag} failed verification: ${verification.detail} — rolling back`);
      rollback();
      return 1;
    }
    log(`verified ${latest.tag}: ${verification.detail}`);
    const patched = patchClientConfig(latest.tag);
    if (!patched.ok) {
      log(`client configuration not updated: ${patched.detail}`);
      rollback();
      return 1;
    }
    writeManifest({
      tag: latest.tag,
      sha: latest.sha,
      previous_tag: installed.tag || null,
      source: SOURCE,
      release_branch: RELEASE_BRANCH,
      install_dir: INSTALL_DIR,
      client_config: CLIENT_CONFIG,
      client_command: patched.detail,
      verified: verification.detail,
      installed_at: new Date().toISOString(),
    });
    log(`installed ${latest.tag}; the client reloads the server when the configuration changes`);
    return 0;
  });
}

process.exitCode = await main();
