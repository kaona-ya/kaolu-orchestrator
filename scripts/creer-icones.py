#!/usr/bin/env python3
"""Icônes de Kaolu Orchestrator, au gabarit des autres applications de la suite Kaolu.

Source : assets/icone-source.png (1024 x 1024, fond anthracite mat et halo blanc radial centré, sans métadonnées).
Masque : rectangle aux coins arrondis, rayon 22,37 % du côté, suréchantillonné 4 fois (bords lisses à toutes les
tailles), le même que Kaolu Capture et Kaolu Voice.

Produit :
  - icone.ico                 Windows (fenêtre, barre des tâches, raccourci) : 16 à 256 px, pleine taille ;
  - public/icone.png          favicon et logo de la barre du haut (256 px, pleine taille) ;
  - electron/icone-mac.png    macOS (Dock, creer-app-macos.sh) : grille d'Apple, corps de 824 px centré sur 1024,
                              100 px de marge transparente, pour la même taille visuelle que les autres apps du Dock.

Usage (Pillow requis, seulement pour régénérer) : python scripts/creer-icones.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

RACINE = Path(__file__).resolve().parent.parent
SOURCE = RACINE / "assets" / "icone-source.png"

TOILE = 1024
RAYON = 0.2237
MAC_CORPS = 824
TAILLES_ICO = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def masque_arrondi(taille: int) -> Image.Image:
    ss = taille * 4
    m = Image.new("L", (ss, ss), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, ss - 1, ss - 1), radius=int(round(ss * RAYON)), fill=255)
    return m.resize((taille, taille), Image.LANCZOS)


def arrondie(source: Image.Image, taille: int) -> Image.Image:
    corps = source.resize((taille, taille), Image.LANCZOS).convert("RGBA")
    sortie = Image.new("RGBA", (taille, taille), (0, 0, 0, 0))
    sortie.paste(corps, (0, 0), masque_arrondi(taille))
    return sortie


def main() -> None:
    source = Image.open(SOURCE).convert("RGB")
    if source.size != (TOILE, TOILE):
        raise SystemExit(f"{SOURCE.name} : {TOILE} x {TOILE} attendu, {source.size} trouvé")

    pleine = arrondie(source, TOILE)
    # Windows : chaque taille réduite directement depuis la 1024 (une seule passe de rééchantillonnage).
    pleine.save(RACINE / "icone.ico", format="ICO", sizes=TAILLES_ICO)
    arrondie(source, 256).save(RACINE / "public" / "icone.png", optimize=True)

    # macOS : 824 x 824 centré sur 1024 x 1024.
    mac = Image.new("RGBA", (TOILE, TOILE), (0, 0, 0, 0))
    decalage = (TOILE - MAC_CORPS) // 2
    mac.paste(arrondie(source, MAC_CORPS), (decalage, decalage))
    mac.save(RACINE / "electron" / "icone-mac.png", optimize=True)
    print("icone.ico, public/icone.png et electron/icone-mac.png régénérés")


if __name__ == "__main__":
    main()
