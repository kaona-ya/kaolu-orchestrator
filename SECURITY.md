# Security policy

## Reporting a vulnerability

Please report security issues **privately**, through GitHub: on this repository, open the **Security** tab, then
**Report a vulnerability**. Do not open a public issue, pull request or discussion for a security problem.

A useful report says:

- the version (commit SHA) and the platform (Windows or macOS);
- what an attacker needs (local account, same network, a paired phone…) and what they gain;
- the steps to reproduce, with invented values only: never send a real key, token, path or address.

## Supported versions

Only the latest commit of the `main` branch receives fixes. *Settings → Updates* brings an installed copy up to date.

## Scope

In scope: the code of this repository, meaning the local server, the relay that launches Claude Code, the desktop
shell (Electron), the mobile access server and the context mirror.

Out of scope:

- Claude Code, Electron, Node.js, Tailscale and the other tools the app calls; report those to their own projects;
- a computer that is already compromised, or an attacker who already runs code as your user;
- browser mode (`npm run browser`) on a computer shared with other accounts: the README documents this limit and
  recommends the desktop application there.

## Design summary

The security model is described in the README, section
[Security model (short version)](README.md#security-model-short-version), and the mobile access in
[docs/ACCES-MOBILE.md](docs/ACCES-MOBILE.md). In short:

- the local server listens on `127.0.0.1` only and checks `Host`, `Origin` and a per-launch session token;
- Claude Code is launched without a shell, by absolute path, from closed lists of values;
- mobile access and the context mirror are both off by default;
- API keys live in files of the app's data folder, outside the repository, and only the relay reads them;
- the app sends no telemetry.

---

## Politique de sécurité (français)

**Signaler une faille.** Passe par GitHub, en privé : onglet **Security** du dépôt, puis **Report a vulnerability**.
N'ouvre pas de ticket, de pull request ni de discussion publique pour un problème de sécurité. Indique la version
(SHA), la plateforme, ce qu'il faut à un attaquant et ce qu'il obtient, et les étapes pour reproduire. N'utilise que des
valeurs inventées : jamais une vraie clé, un vrai jeton, un vrai chemin ou une vraie adresse.

**Versions suivies.** Seul le dernier commit de `main` reçoit les correctifs.

**Périmètre.** Le code de ce dépôt est concerné. Claude Code, Electron, Node.js, Tailscale et les autres outils appelés
relèvent de leurs propres projets. Sont aussi hors périmètre un poste déjà compromis et le mode navigateur sur un
ordinateur partagé, une limite documentée dans le README.

Le modèle de sécurité est décrit dans le README et dans [docs/ACCES-MOBILE.md](docs/ACCES-MOBILE.md).
