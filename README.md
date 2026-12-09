# Kaona Orchestrator

A local desktop cockpit (Windows and macOS) for running several **Claude Code CLI** sessions side by side, with a
**web orchestrator** (Gemini Web by default, any https chat works) that plans the work as small tasks you review and
launch with one click.

- Everything runs on your machine: a local server on `127.0.0.1`, an Electron window, built-in terminals.
- It uses **your own Claude Code CLI login**. No API key, no password, nothing about your account is stored by the app.
- The web orchestrator is only opened in your default browser. The app never talks to it: you copy and paste.

> Version française plus bas : [Français](#français).

---

## Install (3 steps)

### 1. Prerequisites

| | |
| --- | --- |
| **Node.js 22.12 or newer** | Windows: installer from <https://nodejs.org>. macOS: `brew install node` ([Homebrew](https://brew.sh)) or the installer from nodejs.org. Check with `node -v`. |
| **Git** | Your projects must be Git repositories. |
| **Claude Code CLI, signed in** | Install it (see Anthropic's Claude Code docs), then run `claude` once in a terminal and sign in with `/login`. |
| A web chat account (optional) | Gemini Web by default. Any https chat works as the "web orchestrator". |

### 2. Get the code and install

```bash
git clone <this repository's URL> kaona-orchestrator
cd kaona-orchestrator
npm install
```

`npm install` also downloads the Electron desktop runtime and the native terminal module (`node-pty`).

### 3. Start

```bash
npm start
```

Or without a terminal:

- **Windows:** double-click `start-windows.vbs`. To get a shortcut, run `npm run shortcut` (or double-click
  `creer-raccourci.vbs`): it creates `Kaona Orchestrator.lnk` in the folder **and on your Desktop**. Right-click it,
  then *Pin to taskbar*.
- **macOS:** double-click `start-macos.command`. The first time, macOS may block it: right-click it, choose *Open*,
  then *Open* again. If the file isn't executable after a download, run `chmod +x start-macos.command`.
  `npm run app:mac` builds `~/Applications/Kaona Orchestrator.app` for the Dock and Launchpad.

---

## First launch: Settings

Nothing has to be edited by hand. On the first launch **Settings** opens by itself.

1. **Claude Code**: the top line says whether the `claude` CLI was found.
2. **Repositories**: click *Add a repository* and fill in these fields.
   - **Name**: what the cards show.
   - **Id**: short, lowercase. It's what the web orchestrator writes in its batches.
   - **Folder**: an absolute path, or `~/…`. It must be a Git repository.
   - **Default model**: `opus`, `sonnet` or `haiku`.
   - **Effort**.
   - **Worktree**: `Yes` runs each session in its own git worktree.
   - You can edit or remove a repository at any time. Removing it never touches the folder on disk.
3. **Claude Code accounts** (optional).
   - The **default account** is your usual CLI login (`~/.claude`).
   - To use a second subscription, *Add an account* with a short folder name, such as `work`. The app then uses
     `~/.claude-work` through `CLAUDE_CONFIG_DIR`.
   - Copy the **sign-in command** shown under the account and run it once in a terminal. Then sign in inside Claude
     Code with `/login`.
   - The app never runs that command and never reads anything from the account folder.
4. **Models**: `opus`, `sonnet` and `haiku` are built in. You can add a custom model alias that your account can use;
   it is passed to `claude --model`.
5. **Language**: FR / EN. It switches live and is also available in the top bar.
6. **Web orchestrator address**: `https://` only. The default is <https://gemini.google.com/app>. A Gem's URL works too.
7. **Optional modules**: *Coordination document* (off by default) shows a Markdown file of your choice in the *Tasks*
   tab and gives a filtered summary to the orchestrators.
8. **Gemini Web guide**: *Copy the Gemini bootstrap prompt*, then paste it into a **new** conversation of your web
   orchestrator. It teaches it your repositories, accounts and models, and the exact batch format.

## Daily use

1. In the web chat, describe what you want done. It answers with **one JSON batch** of tasks.
2. Copy the answer, then click **Import from clipboard** on *Home*. Each task becomes a card. Review and adjust the
   account, model, effort and worktree on each card.
3. **Launch** one card, or **Launch all**. Each session opens in a built-in terminal (*Terminals* tab).
4. When sessions finish or ask something, **Copy full summary** (or the per-session summary). Paste it back to the web
   orchestrator. It answers with what to type, `FERMER` (the cockpit's keyword for "close this session", the same in
   both languages), or local commands to run yourself.
5. **Claude Orchestrator** (optional) runs a *read-only* Claude Code session in plan mode with `Read`, `Grep` and
   `Glob` only. It proposes a batch the same way.

## Where your data lives

| | |
| --- | --- |
| Windows | `%LOCALAPPDATA%\KaonaOrchestrator\` |
| macOS | `~/Library/Application Support/KaonaOrchestrator/` |

That folder holds the following, and **nothing from it is ever inside the Git repository**:

- `config.json` (repositories, accounts, language, address, modules);
- personal orders (`ordres.json`);
- pasted screenshots (`captures/`);
- one-time task files and logs (`taches/`, with `lanceur.log` and `bureau.log`);
- the Electron profile.

The folder is restricted to you: an explicit ACL for you and SYSTEM on Windows, mode `0700` on macOS.

If `config.json` becomes invalid, Settings says why and refuses to overwrite it. Fix it, or click
*Set config.json aside*: it is renamed to `.bak` and the app starts fresh.

## Security model (short version)

- **Local server.**
  - It listens on `127.0.0.1` only and checks the `Host` and `Origin` of every request.
  - Each launch gets a random session token, delivered to the desktop window over IPC and never written into the page.
    In browser mode it arrives as an `HttpOnly; SameSite=Strict` cookie instead.
  - **Browser mode assumes a single-user machine.** The one-time opening secret is passed on the command line of the
    browser (or `open`, `rundll32`), where other accounts of a shared computer can read it (`ps` on macOS) and use it
    before the browser does; the cookie is also sent to any other local port on `127.0.0.1`. Use the desktop
    application (the default) on a shared computer, and keep browser mode (`npm run browser`) for a machine only you use.
  - Strict CSP with a per-page nonce.
  - POST routes accept JSON with an exact list of keys.
- **Launching Claude Code.**
  - No shell is ever used, and executables are called by absolute path.
  - Every value comes from closed lists (repository ids, accounts, models, efforts), and the relay re-checks them.
  - `--dangerously-skip-permissions` and similar flags can never be produced.
  - A second session in a repository that already has one requires a worktree.
- **What leaves the machine.** Summaries copied for the web orchestrator go through a secret filter (tokens, keys,
  passwords, private addresses).
- **What the repository contains.** No telemetry and no network calls of its own. The only outside page is the web
  orchestrator, which you open yourself.

## Tests

```bash
npm test
```

- This runs `test.js` and `test-bureau.js`, including a real Electron run.
- The tests are hermetic: they use a temporary data folder (`KAONA_ORCHESTRATOR_DATA_DIR`) and never touch your
  settings.
- They never send anything to Claude Code.
- `KAONA_ORCHESTRATOR_PROFILS_ESSAI=<folder>` chooses where the temporary Chromium test profile goes.

## Troubleshooting

- **"Built-in terminals unavailable"**: run `npm install` again in this folder, then restart. The external console
  (Windows) still works.
- **`claude` not found**: the app only runs `claude` from fixed absolute locations, never through your `PATH`
  (so a stray `claude` in the current folder or an odd `PATH` entry is never picked up). Supported installs:
  - Windows: the official native installer (`~\.local\bin\claude.exe`) or `npm install -g @anthropic-ai/claude-code`
    with the default npm prefix (`%APPDATA%\npm`).
  - macOS: the official native installer (`~/.local/bin/claude` or `~/.claude/local/claude`), Homebrew
    (`/opt/homebrew/bin`, `/usr/local/bin`), npm global in `~/.npm-global`, Volta, or nvm.
  - Settings shows the exact folders searched when `claude` isn't found.
- **Logs**: `taches/lanceur.log` (server) and `taches/bureau.log` (desktop app), in the data folder above.

## License

No license has been chosen yet (`UNLICENSED`): all rights reserved by the author. Ask before reusing the code.

---

## Français

Un cockpit de bureau local (Windows et macOS) pour lancer plusieurs sessions **Claude Code CLI** côte à côte. Un
**orchestrateur Web** (Gemini Web par défaut, ou tout chat en https) découpe le travail en chantiers que tu relis et
lances d'un clic.

- Tout tourne sur ta machine : serveur local sur `127.0.0.1`, fenêtre Electron, terminaux intégrés.
- Le cockpit utilise **ta propre connexion à Claude Code CLI** : aucune clé API, aucun mot de passe, rien de ton
  compte n'est gardé par l'application.
- L'orchestrateur Web s'ouvre seulement dans ton navigateur. L'application ne lui parle jamais : tu copies et colles.
- **Mode navigateur (`npm run browser`) : poste à un seul utilisateur.** Le secret d'ouverture, à usage unique, passe
  par la ligne de commande du navigateur (ou de `open`, `rundll32`) : sur un ordinateur partagé, un autre compte peut
  la lire (`ps` sur le Mac) et s'en servir avant le navigateur ; le cookie de session part aussi vers tout autre port
  de `127.0.0.1`. Sur un ordinateur partagé, utilise l'application de bureau (le mode par défaut).

### Installation (3 étapes)

1. **Prérequis**
   - **Node.js 22.12 ou plus** (Electron 45 l'exige pour son installation). Windows : installeur de <https://nodejs.org>. Mac : `brew install node`. Vérifie avec `node -v`.
   - **Git** : tes projets doivent être des dépôts Git.
   - **Claude Code CLI installé et connecté** : lance `claude` une fois dans un terminal, puis `/login`.
2. **Récupérer et installer** :
   ```bash
   git clone <adresse de ce dépôt> kaona-orchestrator
   cd kaona-orchestrator
   npm install
   ```
3. **Lancer** : `npm start`. Sans terminal :
   - **Windows** : double-clic sur `start-windows.vbs`. `npm run shortcut` crée un raccourci dans le dossier et sur le
     Bureau.
   - **Mac** : double-clic sur `start-macos.command`. La première fois : clic droit, *Ouvrir*. `npm run app:mac` crée
     l'application dans `~/Applications`.

### Premier lancement

**Paramètres** s'ouvre tout seul. Tout se règle là, rien n'est à écrire à la main.

- **Dépôts** : ajout, modification et retrait. Pour chacun, tu choisis :
  - le nom et l'id ;
  - le dossier (absolu ou `~/…`, avec un `.git`) ;
  - le modèle (`opus`, `sonnet`, `haiku`, ou un alias ajouté) ;
  - l'effort et le worktree.
- **Comptes Claude Code** :
  - Le compte par défaut (`~/.claude`) est toujours là.
  - Un compte de plus, c'est un nom de dossier (`.claude-<nom>`, via `CLAUDE_CONFIG_DIR`).
  - Copie la **commande de connexion** affichée, lance-la une fois dans un terminal, puis `/login` dans Claude Code.
- **Langue FR / EN** : appliquée tout de suite.
- **Adresse de l'orchestrateur Web** : https seulement.
- **Modules** : le document de coordination est éteint par défaut.
- **Guide Gemini Web** : *Copier le prompt d'amorçage Gemini*, puis colle-le dans une **nouvelle** conversation.

### Au quotidien

1. Demande des chantiers au chat. Il répond par **un lot JSON**.
2. Copie la réponse, puis clique sur **Importer depuis le presse-papiers**. Relis les cartes.
3. Lance une carte, ou **Tout lancer**. Chaque session s'ouvre dans un terminal intégré.
4. **Copier le bilan complet**, puis colle-le au chat. Il répond par le texte à taper, `FERMER`, ou des actions locales.

### Données

Le dossier de données :

- Windows : `%LOCALAPPDATA%\KaonaOrchestrator\`
- Mac : `~/Library/Application Support/KaonaOrchestrator/`

Il contient `config.json`, les ordres perso, les captures, les tâches et les journaux. Il est protégé (ACL sous
Windows, `0700` sur Mac) et n'est jamais dans le dépôt Git.

### Tests

`npm test`. Les tests sont hermétiques : ils ne lisent ni n'écrivent tes vrais réglages et ne lancent jamais Claude Code.
