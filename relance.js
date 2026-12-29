'use strict';
// Relance de Kaolu Orchestrator après une mise à jour (Paramètres > Mises à jour > Redémarrer). Lancé par le serveur,
// détaché, juste avant qu'il s'arrête : `node relance.js --attendre <pid> [--attendre <pid>] [--npm-ci] [--raccourci]
// --mode bureau|fenetre`. Arguments en liste fermée ; rien ne vient d'une page.
// 1. Attend la fin des processus donnés (le serveur, et l'application de bureau qui le portait) : sous Windows,
//    node_modules (electron.exe, node-pty) reste verrouillé tant qu'ils tournent.
// 2. --npm-ci (package-lock.json a changé) : `npm ci` dans le dossier de l'application, par le Node du système et le
//    npm-cli.js installé avec lui (chemin absolu, sans shell).
// 3. --raccourci (icône changée) : Windows, le raccourci « Kaolu Orchestrator.lnk » est refait s'il existait
//    (creer-raccourci.vbs, par cscript) ; Mac, ~/Applications/Kaolu Orchestrator.app est refaite si elle existait.
// 4. Rouvre l'application : bureau = l'Electron de node_modules sur ce dossier ; fenetre = `node serveur.js --fenetre`.
// Le dossier de données (KAONA_ORCHESTRATOR_DATA_DIR) suit par l'environnement. Journal : taches/mise-a-jour.log.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ICI = __dirname;
const MODES = ['bureau', 'fenetre'];
const ATTENTE_MAX_MS = 90000;
const NPM_DELAI_MS = 15 * 60 * 1000;
const PID = /^[1-9]\d{0,9}$/;

function lireArguments(argv) {
  const r = { attendre: [], npmCi: false, raccourci: false, mode: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--attendre' && PID.test(argv[i + 1] || '') && r.attendre.length < 2) r.attendre.push(Number(argv[++i]));
    else if (a === '--npm-ci') r.npmCi = true;
    else if (a === '--raccourci') r.raccourci = true;
    else if (a === '--mode' && MODES.includes(argv[i + 1])) r.mode = argv[++i];
    else throw new Error(`argument refusé : ${String(a).slice(0, 40)}`);
  }
  if (!r.mode) throw new Error('--mode bureau|fenetre attendu');
  if (!r.attendre.length) throw new Error('--attendre <pid> attendu');
  return r;
}

// Arguments de la relance, côté serveur (le même format, relu par lireArguments).
function argumentsRelance({ pids, npmCi = false, raccourci = false, mode }) {
  return [path.join(ICI, 'relance.js'), ...pids.flatMap((p) => ['--attendre', String(p)]), ...(npmCi ? ['--npm-ci'] : []), ...(raccourci ? ['--raccourci'] : []), '--mode', mode];
}

// npm installé avec ce Node : Windows <node>\node_modules\npm, Mac/Homebrew <prefix>/lib/node_modules/npm.
function trouverNpmCli(node = process.execPath, existe = fs.existsSync) {
  const d = path.dirname(node);
  return [
    path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(d, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((c) => existe(c)) || null;
}

function vivant(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

function lancer(exe, args, options = {}) {
  return new Promise((ok) => {
    execFile(exe, args, { cwd: ICI, shell: false, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options }, (err, sortie, erreur) => {
      ok({ ok: !err, message: err ? String(erreur || err.message).trim().split(/\r?\n/).slice(-3).join(' | ') : '' });
    });
  });
}

async function principal() {
  const noyau = require('./noyau');
  const fichier = path.join(noyau.DOSSIER_TACHES, 'mise-a-jour.log');
  noyau.preparerDossier(path.dirname(fichier));
  const journal = (l) => { try { fs.appendFileSync(fichier, `${new Date().toISOString()} ${l}\n`); } catch { /* tant pis */ } };
  const a = lireArguments(process.argv.slice(2));
  journal(`[relance] attente de ${a.attendre.join(', ')} (mode ${a.mode}${a.npmCi ? ', npm ci' : ''}${a.raccourci ? ', raccourci' : ''})`);
  const fin = Date.now() + ATTENTE_MAX_MS;
  while (a.attendre.some(vivant)) {
    if (Date.now() > fin) {
      journal('[relance] l\'application tourne encore : relance abandonnée');
      return;
    }
    await pause(300);
  }
  await pause(800);

  if (a.npmCi) {
    const npm = trouverNpmCli();
    if (!npm) journal('[relance] npm introuvable à côté de Node : lance « npm ci » dans le dossier de l\'application');
    else {
      const r = await lancer(process.execPath, [npm, 'ci', '--no-audit', '--no-fund'], { timeout: NPM_DELAI_MS });
      journal(r.ok ? '[relance] npm ci : fait' : `[relance] npm ci a échoué : ${r.message}`);
    }
  }

  if (a.raccourci) {
    if (process.platform === 'win32' && fs.existsSync(path.join(ICI, 'Kaolu Orchestrator.lnk'))) {
      const cscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cscript.exe');
      const r = await lancer(cscript, ['//nologo', path.join(ICI, 'creer-raccourci.vbs')], { timeout: 60000 });
      journal(r.ok ? '[relance] raccourci refait' : `[relance] raccourci non refait : ${r.message}`);
    } else if (process.platform === 'darwin' && fs.existsSync(path.join(os.homedir(), 'Applications', 'Kaolu Orchestrator.app'))) {
      const r = await lancer('/bin/bash', [path.join(ICI, 'creer-app-macos.sh')], { timeout: 5 * 60 * 1000 });
      journal(r.ok ? '[relance] application du Mac refaite' : `[relance] application du Mac non refaite : ${r.message}`);
    }
  }

  let exe;
  let args;
  if (a.mode === 'bureau') {
    try {
      exe = require(path.join(ICI, 'node_modules', 'electron'));
    } catch (e) {
      journal(`[relance] Electron introuvable (${e.message}) : relance l'application à la main`);
      return;
    }
    args = [ICI];
  } else {
    exe = process.execPath;
    args = [path.join(ICI, 'serveur.js'), '--fenetre'];
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Electron est une application fenêtrée : rien à cacher. Le serveur du mode fenêtre (console) reste caché.
  const enfant = spawn(exe, args, { cwd: ICI, env, detached: true, stdio: 'ignore', shell: false, windowsHide: a.mode === 'fenetre' });
  enfant.on('error', (e) => journal(`[relance] relance impossible : ${e.message}`));
  enfant.unref();
  journal(`[relance] application relancée (${a.mode})`);
}

if (require.main === module) {
  principal().catch((e) => {
    try {
      const noyau = require('./noyau');
      fs.appendFileSync(path.join(noyau.DOSSIER_TACHES, 'mise-a-jour.log'), `${new Date().toISOString()} [relance] ${e.message}\n`);
    } catch { /* rien de plus */ }
    process.exitCode = 1;
  });
}

module.exports = { lireArguments, argumentsRelance, trouverNpmCli, MODES };
