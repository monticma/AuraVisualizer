# AuraVR — note d'architecture

> État : 2026-11-24 · décisions actées : **table holographique**, **serveur live**, **Three.js dédié**, **accès Wi-Fi**.

## 1. Objectif et périmètre

Afficher le graphe d'architecture produit par Aura (`.aura/graph.db`) dans un **Meta Quest 3S**,
via le navigateur du casque. AuraVR est une **surface de lecture** : il n'analyse rien, n'écrit
rien, ne remplace ni Aura ni AuraVisualizer.

**Dans la v1** : un dépôt, vue d'ensemble, sélection, filtres, détail d'un fichier.
**Hors v1** : collaboration, édition de code, AR/passthrough, déploiement public, portage des
9 vues 2D, historique animé.

## 2. Constats vérifiés (avant de concevoir)

| Constat | Preuve |
|---|---|
| Le fichier réel est `.aura/graph.db` (SQLite), pas `aura.db` | schéma lu ; VS Code le passe en `AURA_DB_PATH` |
| Le **dépôt de référence** est **ThorV2** | 762 fichiers · 4 710 arêtes · 7 702 symboles · 19 191 appels · 36 cycles (120 appartenances) · 309 paires de co-change · 26,9 Mo |
| **ThorDev n'est pas un dépôt** : c'est un dossier regroupant plusieurs repos | agrégat à 2 322 fichiers · 13 424 arêtes → **test de charge**, pas cible nominale |
| `3d-force-graph` n'a **aucun** support XR | 0 occurrence de `xr` / `setAnimationLoop` dans son bundle |
| AuraVisualizer ne fait aucun instancing | 1 mesh par nœud, `InstancedMesh` absent de `webview/js` |
| Une webview VS Code ne peut pas entrer en session immersive | `immersive-vr` exige un contexte navigateur |
| Le schéma évolue, **tables et colonnes** | ThorDev (ancien) : ni `community_labels` ni `cochange_pairs`, et `nodes` sans `cognitive` / `pagerank` — ThorV2 les a |
| `meta.fingerprint` n'existe pas partout | absent sur ThorDev, présent sur ThorV2 → clé de cache à prévoir en repli |

Conséquence : le rendu VR est **écrit à neuf** ; ce qui se réutilise, c'est le **schéma SQLite**
comme contrat, et quelques modules purs.

## 3. Architecture

```
Aura (VS Code)                  AuraVR
┌─────────────┐  écrit  ┌──────────────────┐  sql.js (snapshot)  ┌─────────────────┐
│ analyse     │────────►│ .aura/graph.db   │◄────────────────────│ serveur Node    │
│ Tree-sitter │ SQLite  │  (lecture seule) │                     │ :8443 /api+dist │
└─────────────┘         └──────────────────┘                     └────────┬────────┘
                                                                          │ localhost (tunnel adb)
                                                                 ┌────────▼────────┐
                                                                 │ Quest Browser   │
                                                                 │ Three.js + WebXR│
                                                                 └─────────────────┘
```

- **Contrat = le schéma SQLite.** Ne pas importer le code d'Aura (couplé à `vscode`).
  Recopier uniquement les types `GraphNode` / `GraphLink` / `GraphMeta` dans `shared/`.
- **Snapshot sql.js** : la base est lue en entier en mémoire, rechargée quand le `mtime` change.
  Aucun verrou, aucun risque avec l'extension qui écrit. 27 Mo (ThorV2) ⇒ ~150 ms et 2–3× en RAM :
  recharger **hors session VR**, jamais pendant.
- **Un seul port** : Vite en `middlewareMode` dans Fastify. Un seul `adb reverse` à maintenir.

```
AuraVR/
├── server/
│   ├── db.ts        ouverture snapshot, détection des tables présentes
│   ├── api.ts       routes JSON
│   └── layout.ts    d3-force-3d + cache disque
├── shared/types.ts
└── web/
    ├── data/api.ts        client API (layout précalculé côté serveur)
    ├── scene/             graph-scene (instancing, pick, boucle) · label-fit (placement)
    ├── xr/                rig · input · labels · wrist-menu · detail-card · beacon
    │                      · frame-governor · canvas
    └── ui/                HUD 2D desktop (fallback obligatoire)
```

Le **fallback desktop** (même scène, `OrbitControls`) n'est pas un bonus : c'est la boucle de
développement. Toute la P0 se valide sans casque.

## 4. Contrat d'API

| Route | Réponse |
|---|---|
| `GET /api/meta` | `meta` + `capabilities` (tables présentes) + `counts` + `languages` + `revision` |
| `GET /api/graph?level=files&types=…&confidence=…` | `{ revision, nodes[], links[] }` |
| `GET /api/file/:id` | nœud + symboles + entrants/sortants + cycles + co-change |
| `GET /api/search?q=…&limit=20` | nœuds correspondants |
| `GET /api/hotspots?n=50` | top risque |
| `GET /api/layout?mode=relief\|constellation` | `{ revision, seed, positions }` (servi depuis le cache) |
| `GET /api/revision` | `{ revision, stale }` — `stale` quand le fichier a changé depuis le snapshot chargé |
| `GET /api/session?state=immersive\|desktop` | réserve le snapshot : aucune relecture pendant la session (TTL 45 s) |

- `revision` = `meta.fingerprint`, avec repli `analyzedAt + totalFiles` sur les bases anciennes.
  Sert d'`ETag` et de clé de cache layout.
- `capabilities` est calculé depuis `sqlite_master` **et** `PRAGMA table_info` : une base
  ancienne peut avoir la table `nodes` sans les colonnes `cognitive` / `pagerank`.
- Défauts du profil « architecture » : `types` exclut `doc-reference` (2 497 des 4 710 arêtes
  de ThorV2, soit 53 %) ; `confidence` par défaut à 0, sélecteur 0 / 0.5 / 0.6 / 0.8 / 0.9 / 1
  (même choix que le panneau VS Code, qui s'ouvre sur « toutes les arêtes »).
- Mesuré sur ThorV2 : 762 nœuds + 2 213 arêtes = **443 Ko brut / 34,7 Ko gzip** (772 Ko / 51 Ko
  si `doc-reference` est inclus). Cible : **< 100 Ko gzip**.
- Le layout est calculé **côté serveur**, pas dans un worker client : c'est ce qui garantit
  des coordonnées identiques d'une session à l'autre, et le cache disque les rend gratuites.

Correspondance base → scène :

| Table | Usage VR |
|---|---|
| `nodes` (762) | nœuds fichiers — position, couleur (langage), métrique (Y) |
| `edges` (4 710, **2 213** par défaut) | arêtes — filtrées par type, opacité selon budget |
| `symbols` (7 702) | **à la demande**, à l'expansion d'un fichier |
| `function_calls` (19 191) | **jamais d'un bloc** — flux d'un fichier/symbole focalisé |
| `cycles` (120) | anneaux rouges |
| `cochange_pairs` (309) | arcs en mode « couplage » (si la table existe) |

## 5. Rendu

| Élément | Représentation | Coût |
|---|---|---|
| 762 nœuds | **1** `InstancedMesh`, icosaèdre 20 tris, `instanceColor` | 1 draw call, ~15 k tris |
| 4 710 arêtes (2 213 par défaut) | **1** `LineSegments` + couleurs par sommet | 1 draw call |
| labels (autant que la table en contient) | **P0 : projection DOM** (0 draw call) ; **P1 : deux atlas canvas + `InstancedMesh` billboardé** — un pour les noms permanents, un pour le survol 1-hop, afin qu'un survol ne réuploade jamais la grande texture | 0 → 2 draw calls |
| carte de détail | `troika-three-text` (1–2 textes) | 2 draw calls |

- **Épaisseur des arêtes** : `gl.LINES` reste à 1 px dans le casque — quasi invisible.
  Tranché en P1, puis revu : **lignes fines partout**, la couche de focus se distingue par
  l'opacité des sommets, pas par la géométrie. Les rubans face caméra ont été retirés.
- **Labels** : `troika-three-text` crée un mesh par texte ; 64 textes = 64 draw calls. D'où
  l'atlas pour les labels de nœuds. Le menu poignet et la carte de détail sont des textures
  canvas : aucune dépendance de texte 3D n'a été ajoutée.
- **Texte lisible** : hauteur de capitale ≥ 12 mm à 1,5 m pour du texte courant, ≥ 20 mm pour
  du texte dense.
- **Pas** d'ombre, **pas** de bloom. MSAA 4x. 90 fps visés, 72 en repli. Seule exception : un
  halo radial unique sous le graphe (1 quad, additif) — c'est ce qui accroche le graphe dans la
  profondeur quand il n'y a ni sol ni grille.
- **Gouverneur de trame** : fenêtre 180, chauffe 90, descente après 2 fenêtres mauvaises,
  remontée après 5 bonnes, publication `static | interactive | full` (pattern repris de
  `AuraVisualizer/docs/Ideas/CodeXR.md`). Les abonnés : labels, particules, épaisseur d'arêtes.
- **Budget de lisibilité séparé du FPS** : le ratio arêtes/nœuds décide de l'opacité globale,
  du nombre de labels et du flux ; la couche de focus (survol, sélection, chemin) reste à
  pleine opacité et se dessine à part.
- **Test de charge ThorDev** : 2 322 nœuds → ~46 k tris, toujours 2 draw calls. C'est la
  densité d'arêtes qui coûte, pas le nombre de nœuds.

## 6. Design VR

### Deux modes, pas un

| Mode | Géométrie | Question |
|---|---|---|
| **Relief** (défaut) | force en 2D sur le plan XZ, **Y = métrique** (complexité / risque / churn) | « Où sont les pics ? » |
| **Constellation** | force 3D bornée dans 1,6 × 1,0 × 0,5 m | « Comment c'est connecté ? » |

Le relief est ce que la stéréo apporte et que l'écran ne donne pas : un terrain qu'on lit en se
penchant. La constellation sert la lecture de structure.

À l'échelle de ThorV2 (762 nœuds), le dépôt tient en un objet unique — c'est ce qui rend la
table crédible. Au-delà d'environ 2 000 nœuds (cas de l'agrégat ThorDev), on agrège par
`group_name` : ThorV2 compte 12 groupes (`Docs` 207, `Src` 153, `Include` 118, `Vendor` 81…).

### Interaction

| Entrée | Action |
|---|---|
| rayon droit | survol → couche de focus (1-hop) + label |
| gâchette | sélectionner / épingler → carte de détail |
| grip | saisir la table (rotation / échelle) |
| stick gauche | dolly (rapprocher la table) |
| stick droit ← → | snap turn 30° |
| A | filtres (langage, dead code, cycles, risque) |
| B | Relief ↔ Constellation |
| menu poignet gauche | hotspots, recherche, légende |

### Confort et lisibilité

- Horizon fixe, snap turn, vignette en translation, **aucun mouvement de caméra automatique**
  (pas de « fly to node » : on attire le nœud ou on allume une balise).
- Mode assis dès la première session ; bouton recentrer.
- Zoom sémantique = navigation : dépôt → communauté/dossier → fichier (symboles) → flux
  d'appels. On ne traverse jamais 13 000 arêtes.
- Pas de clavier VR : on choisit en 2D, on explore en VR.

## 7. Accès depuis le casque

WebXR exige un contexte sécurisé (HTTPS ou `localhost`). Le tunnel adb donne `localhost` **sur
le casque** sans certificat et sans rien exposer sur le LAN.

```bash
# 1. adb — sur cette Leap 15.6, repo-oss ne fournit pas android-tools
mkdir -p ~/.local/share/android-platform-tools ~/.local/bin
curl -L -o /tmp/pt.zip https://dl.google.com/android/repository/platform-tools-latest-linux.zip
unzip -q /tmp/pt.zip -d ~/.local/share/android-platform-tools
ln -sf ~/.local/share/android-platform-tools/platform-tools/adb ~/.local/bin/adb

# 2. accès USB sans root (règles udev, vendor Oculus 2833)
sudo -A zypper install android-udev-rules

# 3. casque en mode Développeur, câble USB *de données*, « Autoriser le débogage USB » accepté
adb devices
adb tcpip 5555                    # une fois, pour passer en Wi-Fi
adb connect 192.168.x.y:5555

# 4. le tunnel — à réémettre après chaque débranchement / reboot / perte Wi-Fi
npm run tunnel
npm run tunnel -- --wifi 192.168.x.y   # fait tcpip + connect + reverse
```

`npm run tunnel` vérifie toute la chaîne (adb présent, serveur à l'écoute, appareil autorisé,
`reverse` réellement listé) et nomme chaque panne : c'est ce qui distingue un `adb reverse`
manquant d'un serveur arrêté — les deux donnent `ERR_CONNECTION_REFUSED` sur le casque. Le
script croise `adb devices` et `lsusb` pour séparer trois cas : casque absent du bus (câble de
charge seule), casque vu par le noyau mais pas par adb (mode développeur ou serveur adb), et
casque non autorisé.

**Deux gestes, pas un.** Le mode développeur s'active dans l'app **Meta Horizon** du téléphone,
et il n'est pris en compte qu'après redémarrage du casque : tant que « Paramètres → Système →
Options pour les développeurs » n'apparaît pas dans le casque, il est inactif. Une fois le câble
branché, une **notification USB** apparaît dans la barre du casque : c'est elle qui propose le
mode « Transfert de fichiers » (interface MTP `06/01/01`). Sans ce choix, le casque reste en
mode streaming et n'expose aucune interface ADB, même développeur activé.

**Le mode Link remplace ADB.** Si « Connexion USB pour les applications » (paramètres Link du
casque) est actif, le Quest expose XRSP / Crosswind / Highwind (`ff/8a`, `ff/8b`, `ff/8c`) et
plus aucune interface ADB (`ff/2a/01`) ni MTP (`06`) : adb ne peut rien voir, quel que soit le
câble. Désactiver ce réglage, redémarrer le casque, rebrancher. L'interface « Connexion USB pour
les applications » et le menu « Autorisations » du casque ne concernent ni l'un ni l'autre adb.

**Un hub bus-powered ne suffit pas.** Le casque demande plus de courant que ce qu'il reste sur un
hub non alimenté : le noyau refuse alors sa configuration (`rejected 1 configuration due to
insufficient available bus power`) et le casque reste en charge seule, sans aucune interface USB —
`adb` ne peut rien voir. Port arrière de la carte mère, ou hub alimenté par secteur. Le script
détecte le cas via le chemin sysfs (`1-6.2` = derrière un hub).

**Le câble doit transporter des données.** Un câble de charge seule ne fait jamais apparaître le
casque, et le casque l'annonce lui-même dans Link (« le câble connecté ne permet pas le
transfert de données »). Un port USB-A suffit : adb se contente d'USB 2.0 (480 Mb/s), donc un
câble USB-A → USB-C *de données* fait l'affaire sur un PC sans USB-C. Le mode développeur s'active depuis l'app **Meta Horizon** du
téléphone (Appareils → Paramètres du développeur), pas dans le casque ; le casque n'affiche le
dialogue d'autorisation qu'une fois la liaison de données établie. « Connexion USB pour les
applications » dans Link concerne le streaming PCVR, pas adb.

Le serveur écoute sur `127.0.0.1:8443` uniquement ; le casque ouvre `http://localhost:8443`.
Sans tunnel, `localhost:8443` **sur le casque** ne mène à rien : d'où le refus de connexion,
en `http` comme en `https` (le port est fermé côté casque, pas côté serveur).

### Variante sans adb : HTTPS sur le LAN

```bash
npm run vr               # = serveur HTTPS sur 0.0.0.0:8443, préflight compris
npm run dev:tls          # équivalent brut : AURAVR_TLS=1 sur 0.0.0.0:8443
```

Le serveur génère un certificat auto-signé dans `.auravr/tls/` (SAN : `localhost`, `127.0.0.1`,
toutes les IPv4 de la machine) et sert la même application en HTTPS. Le casque ouvre
`https://<ip-du-pc>:8443` et accepte l'avertissement : l'origine reste un **contexte sécurisé**,
donc `immersive-vr` fonctionne malgré le certificat non signé.

C'est la voie à préférer en session : `adb reverse` meurt à chaque mise en veille du casque, à
chaque perte Wi-Fi et à chaque redémarrage — un tunnel qui tombe en pleine lecture. HTTPS ne
dépend de rien d'autre que du réseau local. Contrepartie : le graphe est joignable sur le LAN,
donc `AURAVR_HOST=127.0.0.1` si ce n'est pas voulu.

`GET /api/diag` renvoie le dernier rapport de géométrie envoyé par le client en session
(hauteur des yeux, du plateau, échelle, étendue verticale des nœuds) : c'est ce qui permet de
diagnostiquer un cadrage sans console dans le casque.

| Repli | Quand | Réserve |
|---|---|---|
| Certificat réel (DNS-01) + DNS local | usage quotidien sans adb | demande un domaine et un DNS maîtrisé |
| Tunnel Cloudflare / ngrok | démo à distance | les chemins de fichiers du graphe transitent par un tiers |
| `mkcert` + CA utilisateur sur le casque | — | installation de CA fragile sur Horizon OS |

## 8. Réutilisation depuis AuraVisualizer

| Module | Réutilisable | Comment |
|---|---|---|
| `webview/js/graph-config.js` | oui, tel quel | couleurs langages / arêtes / icônes |
| `webview/js/*-core.js` (`risk`, `cochange`, `arch`, `seed`) | oui | copie dans `web/` |
| `src/graph/city-core.ts` | oui (P3) | pur, testé |
| `src/graph-db.ts` | non | couplé au reste de l'extension ; le schéma suffit |
| `webview/js/app.js`, `sprites.js` | non | globals + 1 mesh/nœud, non VR-compatible |

## 9. Découpage

### P0 — socle desktop ✅

Serveur + API + scène Three.js instanciée + layout serveur + HUD 2D. Mesuré le 2026-11-25 sur
**ThorV2** (Chromium, 1233 × 1191) :

| Critère | Cible | Mesuré |
|---|---|---|
| Nœuds / arêtes (profil par défaut) | 762 / 2 213 | 762 / 2 213 |
| Draw calls (sélection comprise) | < 8 | **4** (6 avec l'anneau de sélection) |
| Triangles | — | 15,3 k |
| `/api/graph` | < 100 Ko gzip | **34,7 Ko** (443 Ko brut) |
| Layout relief, à froid | < 1 s | **563–676 ms** (120 itérations) |
| Layout constellation, à froid | < 1 s | **55–68 ms** |
| Layout en cache | — | **3 ms** |
| Démarrage page (froid / cache) | < 1 s | **884 ms** / **700 ms** |
| Déterminisme | hash identique | `e19dc8a79edd1208` sur deux processus distincts |
| Clic → carte de détail | requise | symboles, métriques, entrantes/sortantes, co-change |

Deux écarts assumés par rapport au plan initial, mesurés puis documentés :

- **le layout est serveur, pas un worker client** — même garantie de déterminisme, plus simple,
  et le cache disque rend le coût nul dès la deuxième visite. La simulation rend la main toutes
  les 10 itérations (`setImmediate`) pour ne pas bloquer les autres requêtes ;
- **les labels sont projetés en DOM en P0** (0 draw call) ; l'atlas de sprites 3D arrive avec
  la session immersive, où le DOM n'existe plus.

Test de charge sur l'agrégat **ThorDev** : 2 322 nœuds / 13 424 arêtes, ≥ 72 fps, mêmes draw
calls. Ce n'est pas un dépôt réel : c'est un plafond de sécurité.

#### Démarrer

```bash
npm install
npm run vr                      # LA commande : préflight + serveur HTTPS + URL à ouvrir
npm run vr -- --prod            # dist/ au lieu de Vite (après npm run build)
npm run vr -- --tunnel          # ajoute aussi le repli adb (http://localhost)
npm run vr -- --db /chemin/.aura/graph.db --port 8444
```

`npm run vr` (`scripts/serve.mjs`) fait le préflight puis lance le serveur et affiche la ligne à
taper dans le casque :

| Vérification | Pourquoi |
|---|---|
| port libre | sinon deux serveurs se disputent `8443` |
| `openssl` + certificat | mode HTTPS, contexte sécurisé sans adb |
| adresse IPv4 du LAN | c'est l'URL à ouvrir dans le casque |
| `firewall-cmd --query-port` | la cause exacte d'`ERR_ADDRESS_UNREACHABLE` |
| casque `adb devices` | seulement utile pour `--no-tls` ou `--tunnel` |

Une seule ligne `✗` annule le démarrage : mieux vaut un refus explicite qu'une session qui ne
charge pas. `Ctrl-C` arrête le serveur (pas de processus orphelin).

Les commandes de plus bas niveau restent disponibles : `npm run dev` (HTTP, `127.0.0.1`),
`npm run dev:tls` (HTTPS seul), `npm run build && npm start` (dist/), `npm run tunnel`.

`AURAVR_DB` (ou `AURA_DB_PATH`) pointe la base ; par défaut `./.aura/graph.db`. `AURAVR_PORT` /
`AURAVR_HOST` changent l'écoute (pas `PORT`/`HOST`, trop souvent exportés par le shell) ;
`AURAVR_TLS=1` active HTTPS (implicite avec `npm run vr`).

### P1 — session VR (3–5 j) · implémenté le 2026-11-25, à valider en casque

`immersive-vr` + `VRButton`, manettes, rayon, sélection, locomotion, menu poignet.

#### Ce qui est en place

| Module | Rôle |
|---|---|
| `web/src/xr/rig.ts` | pose de la table devant l'utilisateur, dolly, hauteur, snap turn 30°, saisie (rotation + hauteur + échelle) |
| `web/src/xr/input.ts` | deux contrôleurs, rayons, survol (couche de focus 1-hop), gâchette, grip, sticks, A/B, haptique |
| `web/src/xr/labels.ts` | atlas canvas + `InstancedMesh` billboardé ; capacité adaptative (24 → 408 cellules, `1024×512` → `4096×2048`), capitale ≈ 13 mm à l'échelle de repos |
| `web/src/scene/label-fit.ts` | « autant de noms que la table en contient » : placement déterministe, test de rectangles en espace écran depuis le point de vue de repos |
| `web/src/xr/wrist-menu.ts` | panneau poignet gauche (canvas, 1 draw call), 2 pages : réglages, 7 points chauds — pas de clavier, la recherche reste côté desktop (§6) |
| `web/src/xr/detail-card.ts` | carte minimale (nom, chemin, langage/groupe/cycles/morts, 5 métriques), **attachée au poignet droit** à 55 % (miroir du menu gauche) ; repli sur un ancrage fixe à gauche de la table si la main n'est pas suivie |
| `web/src/xr/beacon.ts` | anneau pulsé de sélection — remplace le « fly to node » interdit |
| `web/src/xr/frame-governor.ts` | fenêtre 180, chauffe 90, moyenne + p95, `static / interactive / full` |

**Structure acquise** : **tout** ce qui représente la table vit dans `GraphScene.rig` — le halo,
l'anneau, les nœuds, les arêtes, les labels, la balise. C'est une règle, pas une convention : les
nœuds et les arêtes ont d'abord été ajoutés à `scene`, et comme le desktop laisse le rig à
l'identité, le défaut était invisible hors session. En VR, le rig est levé de ~0,95 m et mis à
l'échelle 0,8 : seuls les labels suivaient, et tout le graphe semblait posé un mètre sous ses
propres noms. C'est la cause des trois symptômes de cadrage successifs (« plan à hauteur des
yeux, nœuds en dessous »).

Corollaire pour la validation : **un test qui ne transforme pas le rig ne prouve rien**. Le
protocole ci-dessous fixe une pose (`rig.position.y = 0,95`, `scale = 0,8`) avant de mesurer.

**La caméra n'est jamais écrite en session** : `setModeCamera` et `frameNode` sortent
immédiatement quand `renderer.xr.isPresenting`, et la navigation déplace le rig. Conséquence : aucune vection,
donc pas de vignette, et le desktop descend à **3 draw calls** (grille et disque supprimés).

**La table n'a plus de sol décoratif.** La grille de 2,4 m et le disque opaque sont supprimés :
une grille de taille arbitraire ment sur l'échelle, et sa moitié proche passe devant les nœuds,
ce qui les fait lire « sous le plan ». À la place, un halo radial unique, calé sur l'emprise
réelle du graphe, légèrement plus clair que le vide — c'est la seule façon de lire un « sol »
sur fond noir.

#### Décisions prises

- **Épaisseur des arêtes** : `LineSegments` partout, **aucun ruban**. Les quads face caméra
  ajoutaient de la géométrie et, empilés sur la balise, se lisaient comme un petit arbre
  surgissant du graphe. La couche de focus passe donc uniquement par la couleur de sommet :
  arêtes incidentes à pleine opacité, les autres à 0,10.
- **Labels** : persistants, et **autant que la table en contient** — pas de quota fixe. Sur ce
  dépôt, 18 des 32 nœuds sont nommés en permanence. Le budget n'est qu'un plafond que le
  gouverneur peut abaisser. Deux fichiers homonymes sont désambiguïsés par leur plus court
  suffixe de chemin (`server/api.ts` / `data/api.ts`).
- **Placement** : chaque nom est collé au-dessus de sa sphère, et le chevauchement est testé en
  **rectangles d'espace écran** depuis le point de vue **assis (~12°)** : plus le regard est
  rasant, moins la profondeur sépare deux labels verticalement — c'est donc le cas
  conservateur. Un test en 3D laissait passer des recouvrements visibles.
- **Bascule « Labels »** (menu poignet, bouton A, `xr.toggleLabels()`) : un seul chemin pour
  les trois entrées, et « masqués » veut dire **aucun nom**, nœud pointé compris. Le contenu de
  l'atlas et sa visibilité sont deux états distincts : les avoir confondus laissait la couche
  vide après un aller-retour, parce que la peinture refusait de s'exécuter tant que la couche
  était cachée.
- **Survol** : la couche permanente **s'efface** quand le rayon touche un nœud, et le voisinage
  1-hop prend l'écran (8 noms sur 12 ici, les autres se chevauchant). Seul le nœud pointé est
  forcé. Sans ce basculement, les noms du 1-hop n'avaient aucune place libre et le survol ne
  révélait rien.
- **Carte de détail** : minimale en P1 (identité + métriques), complète en P2 ; au poignet
  droit, comme la palette est au poignet gauche. Une seule surface de lecture, toujours à la
  même distance de l'œil, et jamais derrière le graphe.
- **Intensités des arêtes** : 0,75 au repos, 1,0 pour les incidentes, 0,45 pour le reste. En
  dessous de ~0,4, une couleur sur fond noir se lit comme du bruit gris : les deux premiers
  réglages (0,2/0,1) rendaient le graphe éteint dès qu'on pointait un nœud.
- **Le tampon de couleur des arêtes est une copie** de la palette. Les deux ont d'abord été le
  même tableau : chaque rafraîchissement multipliait la couleur *en place*, donc le graphe
  noircissait un peu plus à chaque survol, sans retour possible.
- **Focus = survol, sinon épinglage.** `selectNode(-1)` libère enfin le focus (il le conservait,
  d'où des arêtes définitivement assombries), et la gâchette dans le vide désélectionne.
- **Pas de nœud à l'origine.** Un nœud absent du layout est placé sur un anneau au bord de la
  table, et une arête dont une extrémité est inconnue est repliée sur l'autre (longueur nulle,
  invisible) au lieu d'être tracée vers `(0,0,0)`. Le client revérifie au démarrage que
  `/api/graph` et `/api/layout` portent la **même révision** : entre les deux requêtes, Aura
  peut avoir terminé une analyse, et c'est cette course qui produisait des lignes vers le vide.
- **Modèles de contrôleurs** : primitives locales. `XRControllerModelFactory` télécharge ses
  glTF depuis `cdn.jsdelivr.net` — un tiers entre le graphe et le casque, hors sujet ici.
- **Snapshot** : le client pingue `/api/session?state=immersive` toutes les 10 s pendant la
  session ; le serveur ne recharge plus la base tant que la réservation est active. À la
  sortie, `/api/revision` déclenche un bandeau « rechargez la page » si une analyse est arrivée.

#### Protocole de validation en casque

```bash
npm run dev
adb devices && adb reverse tcp:8443 tcp:8443
# Quest Browser → http://localhost:8443 → « ENTER VR »
```

À vérifier, dans l'ordre : **les noms et les nœuds coïncident** (c'est le test qui a manqué
trois fois), entrée/sortie de session sans recharger la page (le desktop doit retrouver son
état), 72 fps stables au gouverneur en `full`, survol + label + gâchette sur 20 nœuds, snap
turn sans roulis, recentrage, menu poignet, lisibilité des labels à 0,6 m. Aucune erreur
console attendue.

Le menu poignet affiche `fps · qualité · H <yeux> R <plateau> S <échelle>` et pousse le même
rapport toutes les 3 s ; `curl -s localhost:8443/api/diag` le relit après coup.

### P2 — UX VR (1–2 sem)

Couche de focus, zoom sémantique (fichier → symboles → appels), carte de détail en 3D,
filtres, budgets de trame et de lisibilité.

### P3 — vues riches

City/relief habillé, arcs de co-change, cycles, axes métriques, lecture temporelle.

## 10. Risques

| Risque | Parade |
|---|---|
| Encombrement visuel (risque principal) | filtres par défaut, couche de focus, budget de densité |
| Nausée / inconfort | snap turn, vignette, zéro mouvement auto, mode assis |
| `adb reverse` perdu à chaque reconnexion | script `npm run tunnel` + message d'erreur explicite côté client |
| Dérive de schéma entre versions d'Aura | `capabilities` depuis `sqlite_master`, jamais de table supposée |
| Arêtes 1 px invisibles | quads instanciés pour la couche de focus (fait en P1) |
| RAM du snapshot (2–3× la taille du fichier : 27 Mo pour ThorV2) | rechargement uniquement hors session |
