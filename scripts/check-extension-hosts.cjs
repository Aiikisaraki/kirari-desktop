'use strict';
// Run with node scripts/check-extension-hosts.cjs from a sibling checkout of the six repos.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const ts = require('typescript');
const desktop = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kirari-hosts-'));

function loadDesktop() {
  const modules = ['host', 'jsonrpc', 'manifest', 'runtime', 'services', 'types', 'protocol', 'settingsSchema'];
  for (const name of [...modules.map(n => 'extensions/' + n), 'environment', 'ownerState', 'ai/presence/presencePolicy']) {
    fs.mkdirSync(path.dirname(path.join(tmp,name)), {recursive:true});
    const src = fs.readFileSync(path.join(desktop, 'electron', name + '.ts'), 'utf8');
    const {outputText} = ts.transpileModule(src, {compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    }});
    fs.writeFileSync(path.join(tmp, name + '.js'), outputText);
  }
  return require(path.join(tmp, 'extensions/host.js')).ExtensionHost;
}

function stage(name, files) {
  const src = path.resolve(desktop, '../kirari-ext-' + name);
  const dest = path.join(tmp, 'packs', name);
  fs.mkdirSync(dest, {recursive:true});
  for (const f of ['manifest.json', 'bin', ...files]) {
    fs.cpSync(path.join(src, f), path.join(dest, f), {recursive:true});
  }
}

async function main() {
  const processes = require('node:child_process');
  const spawn = processes.spawn;
  const exits = [];
  processes.spawn = (...args) => {
    const child = spawn(...args);
    exits.push(new Promise(resolve => child.once('close', resolve)));
    return child;
  };
  const hosts = {
    desktop: loadDesktop(),
    core: require('../../kirari-core/src/extensions/host.js').ExtensionHost,
  };
  // The Bili client normally fetches anonymous cookies during startup.
  const offline = path.join(tmp, 'offline.cjs');
  fs.writeFileSync(offline, 'globalThis.fetch = async () => { throw new Error("offline smoke"); };');
  for (const k of Object.keys(process.env)) {
    if (!['PATH','SYSTEMROOT','COMSPEC','PATHEXT'].includes(k.toUpperCase())) delete process.env[k];
  }
  Object.assign(process.env, {HOME:tmp, USERPROFILE:tmp, TEMP:tmp, TMP:tmp, KIRARI_HOME:tmp,
    NODE_OPTIONS:'--require "' + offline.split(path.sep).join('/') + '"'});
  const rootDir = path.join(tmp, 'packs');
  fs.mkdirSync(rootDir);
  const failures = [];
  for (const mode of ['none', 'voice', 'both', 'bili']) {
    if (mode === 'voice') stage('voice', ['lib', 'node_modules', 'voices/aishell3', 'voices.catalog.json']);
    if (mode === 'both') stage('bili', ['lib', 'commands']);
    if (mode === 'bili') fs.renameSync(path.join(rootDir, 'voice'), path.join(tmp, 'voice'));
    for (const [name, Host] of Object.entries(hosts)) {
      const host = new Host({rootDir, hostVersion:'smoke', userDataDir:tmp});
      const get = id => name === 'core' ? host.getService(id) : host.services.get(id);
      try {
        for (const entry of fs.readdirSync(rootDir, {withFileTypes:true})) {
          if (!entry.isDirectory()) continue;
          const manifest = JSON.parse(fs.readFileSync(path.join(rootDir,entry.name,'manifest.json')));
          for (const permission of manifest.permissions || []) await host.setPermission(manifest.id,permission,true);
        }
        await host.startAll();
        const tts = get('speech.tts'), bili = get('bili.explore');
        assert.equal(!!tts, ['voice','both'].includes(mode), 'speech.tts');
        assert.equal(!!bili, ['bili','both'].includes(mode), 'bili.explore');
        if (tts) {
          const {voices} = await tts.listVoices();
          assert.equal(voices.length, 174);
          const audio = await tts.synthesize({text:'你好，绮莉。',voiceId:voices[0].id,format:'wav'});
          assert.ok(audio.durationMs > 0 && audio.dataUrl.startsWith('data:audio/wav;base64,UklGR'));
        }
        if (bili) assert.equal((await bili.loginStatus()).loggedIn, false);
      } catch (err) {
        failures.push([name, mode, String(err)]);
      } finally {
        await host.dispose();
        await Promise.all(exits.splice(0));
      }
      for (const id of ['speech.tts','bili.explore']) {
        if (get(id)) failures.push([name, mode, 'still registered: ' + id]);
      }
      console.log(name, mode, failures.some(f => f[0]===name && f[1]===mode) ? 'FAIL' : 'PASS');
    }
  }
  assert.deepEqual(failures, []);
}

main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => {
  return fs.promises.rm(tmp, {recursive:true, force:true, maxRetries:5});
});
