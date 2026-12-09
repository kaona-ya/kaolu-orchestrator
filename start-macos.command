#!/bin/bash
# Kaona Orchestrator (macOS) : double-clic dans le Finder pour ouvrir le cockpit.
# - Premier lancement : installe les dépendances (npm install) si elles manquent, puis ouvre l'application de bureau
#   (Electron). Pour une vraie application dans ~/Applications et le Dock : bash creer-app-macos.sh (ou npm run app:mac).
# - Node.js 20 ou plus est requis (le serveur local tourne sous le Node du système). Avec Homebrew : brew install node.
#   Sans Homebrew : l'installeur macOS de https://nodejs.org.
# - Si le Finder refuse de l'ouvrir (« développeur non identifié ») : clic droit > Ouvrir, une fois. S'il n'est pas
#   exécutable après une copie : chmod +x start-macos.command
set -euo pipefail

ICI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$ICI"

# Le Node du système : Homebrew (Apple Silicon puis Intel), Volta, ~/.local, puis le PATH.
NODE=""
for c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.local/bin/node" "$(command -v node || true)"; do
  if [ -n "$c" ] && [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  echo "Node.js introuvable : installe Node.js 22.12 ou plus (brew install node, ou https://nodejs.org), puis relance." >&2
  read -r -p "Entrée pour fermer… " _ || true
  exit 1
fi
# Node.js 22.12.0 ou plus (Electron 45 : son installation charge un module ESM avec require()).
if ! "$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)'; then
  echo "Node.js $("$NODE" -v) trouvé ($NODE) : il faut la version 22.12 ou plus (brew upgrade node, ou https://nodejs.org)." >&2
  read -r -p "Entrée pour fermer… " _ || true
  exit 1
fi
export PATH="$(dirname "$NODE"):$PATH"

if [ ! -d "$ICI/node_modules/electron" ] || [ ! -d "$ICI/node_modules/node-pty" ]; then
  echo "[kaona] npm install dans $ICI…"
  npm install
fi

# spawn-helper de node-pty : exécutable (une copie ou une archive peut perdre ce droit).
for archi in arm64 x64; do
  if [ -f "$ICI/node_modules/node-pty/prebuilds/darwin-$archi/spawn-helper" ]; then
    chmod +x "$ICI/node_modules/node-pty/prebuilds/darwin-$archi/spawn-helper"
  fi
done

# L'application se détache du Terminal : cette fenêtre peut être fermée.
nohup "$ICI/node_modules/.bin/electron" "$ICI" "$@" >/dev/null 2>&1 &
echo "Kaona Orchestrator s'ouvre. Tu peux fermer cette fenêtre du Terminal."
