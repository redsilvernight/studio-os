# DESKTOP P10 — Packaging, installation, mise à jour et sécurité Windows (`desktop/windows-packaging`)

Base : `origin/desktop/integration` `4b8aad17f1b08840d68ea54d171231dc2f874d58` (P0→P8).
Aucun contrat P1 modifié (pas de `contract-guardian`). Aucune dépendance à P9.
Décision associée : [DEC-0095](decisions/DEC-0095-desktop-p10-installateur-nsis-par-utilisateur-sidecar.md) (`proposed`).

## 1. Audit initial (avant modification)

| Composant | Packaging avant P10 | Cible | Écart | Propriétaire | Action P10 |
|---|---|---|---|---|---|
| Shell Tauri | `studio-desktop.exe` nu (`--no-bundle`), `bundle.active:false` | Application installable | Aucun installateur | `desktop/src-tauri` | Bundle NSIS par utilisateur |
| Dashboard | Embarqué dans le shell (Vite → `desktop/.build/dashboard`) | Idem | Aucun | `dashboard/` | Réutilisé tel quel ; ajout panneau diagnostics/mise à jour |
| Daemon Python | Lancé depuis un venv de développement | Sidecar autonome, sans Python/pip | Pas de gel | `packages/studio-client` | PyInstaller `--onedir` dans `<install>\sidecar\` |
| Version | Trois valeurs écrites à la main | Source unique | Dérive possible | `desktop/scripts` | `desktop/package.json` canonique, `version.mjs --check/--sync` |
| Données utilisateur | `%APPDATA%\StudioOS`, keyring, réglages shell | Séparées du binaire, format versionné | Pas de marqueur de format | `studio_client` | `format.json`, migrations bornées avec sauvegarde |
| Graphify | Provider optionnel (P7), détection PATH | Décision explicite | Non tranché | `studio-code-graph` | Non redistribué (DEC-0095), détection durcie |
| Git | Détecté par PATH | Non embarqué, dégradation propre | PATH relatif possible | `studio-workspaces` | `GIT_ABSENT` conservé, PATH durci |
| Mise à jour | Absente | Mise à jour vérifiée, fail-closed | Aucun plugin | `desktop/src-tauri` | `tauri-plugin-updater` optionnel |
| Logs / diagnostics | Fichiers de logs sans accès UI | Accessibles depuis l'UI, sans secret | Aucun accès | shell + Dashboard | Commandes typées + export expurgé |
| Tray / autostart | Aucun tray, préférence autostart non branchée | Ne rien forcer | — | shell | Constat : aucun tray, aucun autostart imposé (§10) |
| CI | Job Linux uniquement | Validation Windows séparée de la publication | Pas de job Windows | `.github/workflows` | `desktop-validate.yml`, `desktop-release.yml` (manuel) |

## 2. Format d'installation

**NSIS par utilisateur** (`installMode: currentUser`) : installation sous `%LOCALAPPDATA%`, sans
administrateur, WebView2 via `embedBootstrapper`. MSI/WiX n'est pas produit : un seul format
canonique, celui que la chaîne Tauri 2.11 épinglée construit et que le test d'installation
réel vérifie.

Contenu installé : `studio-desktop.exe` (`studio-desktop-dev.exe` pour Dev), `sidecar\` (daemon gelé + `sidecar-manifest.json` +
`THIRD_PARTY_INVENTORY.json`), désinstalleur. Rien de mutable dans le dossier d'installation.
Aucun LLM, fournisseur ni clé API n'est embarqué. Aucun Python, Node, Rust, Git ni pip requis
chez l'utilisateur.

## 3. Build reproductible

```bash
cd desktop
npm ci && (cd ../dashboard && npm ci)
npm run package          # Dashboard → config → sidecar → inventaire → NSIS
```

- Un outil manquant fait échouer le build (`check-prereqs.mjs`) ; aucun chemin de développeur n'est
  écrit dans les artefacts.
- `npm run version:check` échoue si `desktop/package.json`, `Cargo.toml` ou `DAEMON_VERSION`
  divergent ; `npm run version:sync` les réaligne.
- `notices.mjs --check` échoue sur une licence non déclarée ou un copyleft non relu.
- Les outils de développement présents dans l'environnement (mypy, pytest, Pygments, …) sont exclus
  du gel (`--exclude-module`), ainsi que le SDK AWS inutilisé à l'exécution
  (`boto3`/`botocore`/`s3transfer`/`jmespath`, voir §15).

## 4. Sidecar

`--onedir`, jamais `--onefile` : pas d'extraction dans `%TEMP%` à chaque démarrage, pas de dossiers
`_MEI*` orphelins, moins de faux positifs antivirus. `sidecar-manifest.json` =
`{daemon_version, desktop_version, protocol: "studio.local/v1"}` ; le shell refuse de lancer un
daemon au protocole différent et avertit d'une dérive de version. Le backend keyring Windows est
importé explicitement (`--hidden-import keyring.backends.Windows`). Les certificats TLS viennent de
`certifi` (bundle public, pas de secret).

Sous-processus légitimes : le daemon lance `git` (détection/statut) et, si présent, Graphify ;
le shell lance le daemon. Aucun script shell généré, aucune modification du PATH.

## 5. Données utilisateur

| Emplacement | Contenu | À la mise à jour | À la désinstallation |
|---|---|---|---|
| `<install>\` | Binaires, sidecar | Remplacé | Supprimé |
| `%APPDATA%\StudioOS` | `config.toml`, `state.db`, `outbox.db`, `format.json`, `logs\`, `diagnostics\`, `backups\` | Conservé (migration sauvegardée) | Conservé, sauf case « supprimer les données » cochée |
| `%APPDATA%\stable.studio-os.desktop` | Réglages du shell (`settings.json`) | Conservé | Conservé, sauf case cochée |
| Gestionnaire d'identifiants Windows | Identité machine, jetons | Conservé | **Conservé** (étape manuelle, voir §14) |
| Vaults, dépôts, `.studio` | Choisis par l'utilisateur, hors installation | Jamais touchés | Jamais touchés |

`format.json` porte `DATA_FORMAT_VERSION` (1). Au démarrage le daemon lit le marqueur : absent →
créé ; plus ancien → migrations pas à pas après sauvegarde de `config.toml`, `state.db`,
`outbox.db` dans `backups\` ; plus récent, illisible ou non migrable → **code de sortie 3**, rien
n'est modifié (fail-closed). Le shell embarque `SUPPORTED_DATA_FORMAT=1`. Les index dérivés sont
reconstructibles.

## 6. Cycle de vie du daemon

Le shell attache un daemon sain déjà présent ou en démarre un seul ; il le supervise avec un
redémarrage borné et l'arrête à la fermeture (fermeture normale vérifiée : 0 processus restant).
Le hook NSIS arrête (`taskkill /F /T /PID`) avant installation et désinstallation le seul
`studio-daemon.exe` dont l'exécutable est sous le dossier d'installation, pour libérer les fichiers ;
un daemon d'un autre canal ou de développement n'est pas touché.

## 7. Désinstallation

`uninstall.exe` supprime les fichiers et la clé de registre HKCU. Les données §5 sont conservées
par défaut, y compris en mode silencieux. La case « supprimer les données de l'application »
(décochée par défaut) supprime `%APPDATA%\stable.studio-os.desktop`, `%LOCALAPPDATA%\stable.studio-os.desktop`
et `%APPDATA%\StudioOS`. Aucun Vault, projet ni dépôt n'est jamais supprimé.

## 8. Mise à jour

`tauri-plugin-updater` 2.12 (signature minisign) est compilé **seulement** si
`STUDIO_UPDATER_PUBKEY` et `STUDIO_UPDATER_ENDPOINT` sont fournis au build ; sinon aucun updater
n'existe et l'UI affiche `not_configured`. Mise à jour à l'initiative de l'utilisateur uniquement.
Codes d'erreur stables : `not_configured`, `network`, `invalid_metadata`, `invalid_signature`,
`install_failed`. Un artefact corrompu ou mal signé est rejeté avant installation ; les données ne
sont pas touchées.

Depuis B5/T2, le manifeste `latest.json` attendu par l'updater est généré depuis les artefacts
réels par `desktop/scripts/update-manifest.mjs` : format statique du plugin
(`version`/`notes`/`pub_date`/`platforms[windows-x86_64]{url,signature}`) complété d'un bloc
additif et versionné (`schema_version: 1`, `channel` `beta|stable`,
`artifacts{file,size_bytes,sha256}`) que les clients N-1 ignorent (prouvé par un test Rust de
l'updater) ; l'URL est l'asset téléchargeable HTTPS d'une release GitHub. Le manifeste est joint à
la pré-release de tag (B5/T1) et, quand l'updater est compilé dans le build, à la release de canal
(`desktop-dev` → beta, `desktop-prod` → stable ; DEC-0108).

Depuis B6 (DEC-0134), un build de canal est versionné `<canonique>-<canal>.<run_number>`
(`version.mjs --channel-build`) et, quand l'environnement GitHub du canal porte la clé updater,
compile l'updater avec l'endpoint `releases/download/desktop-<canal>/latest.json`. Après
publication, la release précédente du canal est installée puis mise à jour depuis l'application
(`install-test.mjs --upgrade-from`) : réseau coupé et téléchargement interrompu refusés sans
toucher N, puis N → N+1 réel avec données, vault et identifiants intacts. Pendant l'installation
l'UI désactive le bouton et annonce le redémarrage ; un téléchargement interrompu propose de
réessayer sans nouvelle recherche.

Depuis C3 (DEC-0137), la voie stable n'est plus reconstruite : elle est une
**promotion par manifeste** de l'artefact validé sur la voie beta.
`desktop/scripts/promote-channel.mjs` recopie l'installeur octet pour octet
(même SHA-256, même signature minisign) et réécrit `latest.json`
(`channel: stable`, URL de la release cible) ; un SHA-256 ou une taille qui ne
correspond pas au manifeste source est refusé (`hash_mismatch`/`size_mismatch`),
donc un artefact reconstruit ne peut jamais être promu. Le manifeste porte un
champ additif `api_origin` (origine API bakée au build) et la promotion refuse
(`api_origin_mismatch`) de déplacer un artefact entre deux voies dont les
origines diffèrent — un feed stable ne doit jamais pointer vers une API de dev.
Depuis DEC-0162 (qui supersède DEC-0137), cette promotion croisée est refusée :
Dev et Prod sont deux builds distincts. `promote-channel.mjs` n'accepte plus qu'une
restauration dans la voie d'origine du manifeste (`lane_mismatch` sinon, y compris
pour un manifeste sans `channel`), déclenchée uniquement par `workflow_dispatch`
dans `desktop-promote.yml` (voir § 15).

## 9. Signatures

- **Signature de mise à jour** (minisign) : prouve l'authenticité de l'artefact de mise à jour.
  La clé privée reste hors dépôt (`TAURI_SIGNING_PRIVATE_KEY[_PASSWORD]`) ; aucune clé n'est générée
  ni committée.
- **Signature de code Windows** (Authenticode, B4) : **pas de certificat** (DEC-0129,
  coût refusé, aucune alternative gratuite). L'installateur est distribué **non signé** :
  SmartScreen avertit, Smart App Control peut bloquer — assumé. La confiance repose sur
  minisign (update altérée ou mal signée refusée avant installation) + `SHA256SUMS.txt` /
  `provenance.json` par release. La plomberie (`desktop/scripts/windows-signing.mjs`,
  overlay `bundle.windows`, gate `--verify`) reste **dormante** : si un certificat arrive un
  jour, il suffit de renseigner les secrets CI et de poser `STUDIO_REQUIRE_AUTHENTICODE=1`
  (alors, certificat manquant = erreur fatale, et `--verify --require` refuse tout `.exe`
  sans signature de chaîne valide). En attendant, la vérification est en mode rapport et
  un build non signé passe. Ordre le jour venu : signer **pendant** `tauri build` (jamais
  après, sinon les signatures minisign qui couvrent les binaires finaux seraient invalidées).

Secrets CI (environnement `desktop-release`, dormants sans certificat) :
`WINDOWS_CERT_THUMBPRINT` (SHA1 du certificat dans `Cert:\CurrentUser\My`), ou
`WINDOWS_SIGN_PFX_BASE64` + `WINDOWS_SIGN_PASSWORD` (le PFX est importé par `build.mjs`,
le PFX l'emporte sur le thumbprint) ; optionnels : `WINDOWS_SIGN_TIMESTAMP_URL`,
`WINDOWS_SIGN_DIGEST_ALGORITHM`.

La rotation planifiée, la perte et la compromission des deux familles de clés
sont traitées dans `docs/DESKTOP_B4_KEY_RUNBOOK.md`. Une rotation minisign exige
une version-pont signée par l'ancienne clé ; changer directement les deux secrets
rendrait les clients existants incapables d'accepter la nouvelle release.

## 10. Autostart, tray, réseau

- Pas de tray : fermer la fenêtre arrête le shell et le daemon. Pas d'autostart imposé.
- Le daemon écoute uniquement sur `127.0.0.1` (vérifié : aucun écouteur `0.0.0.0`) ; aucune règle
  de pare-feu n'est créée. Le démarrage hors ligne fonctionne (vérifié).
- Aucun droit administrateur pour l'usage quotidien ; aucun runtime mutable dans Program Files.

## 11. Graphify et Git

Décision (DEC-0095) : **Graphify n'est pas redistribué** (stratégies C/D : installation séparée,
seulement détectée). Audit : distribution `graphifyy` 0.9.59, ≈ 175 Mo et 6 806 fichiers (plus du
double du sidecar actuel) ; licence Apache-2.0 avec NOTICE et texte MIT conservé ; l'arbre complet
des dépendances transitives, les marques et le chemin de mise à jour ne sont pas prouvés →
fail-closed. Sans Graphify, Studi'OS démarre et Code Graph affiche `not_installed` ;
hors plage `>=0.9.0,<1.0.0` → `incompatible`.

Git n'est pas embarqué ; son absence donne `git_absent`. Graphify et Git ne sont résolus que sur
des entrées PATH absolues hors dossier courant (anti-détournement).

## 12. Diagnostics et journaux

Depuis le Dashboard (Application) : ouvrir le dossier des journaux, exporter des diagnostics
expurgés (versions Desktop/sidecar, état daemon/serveur, composants optionnels, emplacement des
données), vérifier les mises à jour. L'export ne contient ni jeton, ni mot de passe, ni clé
(vérifié par test). Sur Dev, les diagnostics portent aussi `local_server`
(`not_started|starting|ready|failed`, raison de l'échec Docker Compose et chemin de
`server.log`). Commandes typées ajoutées à la surface fermée du shell : `get_diagnostics`,
`export_diagnostics`, `open_data_folder`, `check_for_update`, `install_update`.

## 13. Chaîne d'approvisionnement

`THIRD_PARTY_INVENTORY.json` (dans `sidecar\`) liste les paquets Python gelés, les crates Rust liées
et les paquets npm d'exécution avec la licence déclarée. **Ce n'est pas un SBOM certifié ni un avis
juridique.** Le dépôt est publié sous Apache-2.0 (`LICENSE`, DEC-0126).
Cinq crates MPL-2.0 (`cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext`, `selectors`) sont
liées statiquement sans modification et revues.

## 14. Tests réalisés

Derniers résultats (Windows 11, pile PostgreSQL/MinIO jetable) :

| Suite | Résultat |
|---|---|
| pytest (repo entier) | 2075 passés, 7 ignorés |
| ruff check / format | propre |
| mypy | 2 erreurs préexistantes (`context/library.py`, `runtime_bindings.py`), aucune dans un fichier P10 |
| tsc, `npm run build`, `check:local-contracts` | propres |
| Vitest (Dashboard) | 900/900 |
| Playwright (Dashboard) | 176/176 |
| cargo test / check / fmt / clippy | 65 tests, propres |
| `npm run test:e2e` (gate) | 56/56 |
| `npm run test:e2e:shell` | 25/25 |
| `npm run test:install` | 28/28 |
| contracts export `--check`, ADR index `--check` | à jour |

Scripts :

| Script | Vérifie |
|---|---|
| `npm run test:install` | Installation silencieuse, disposition, lancement hors ligne, daemon unique, diagnostics, aucun écouteur `0.0.0.0`, fermeture propre, mise à jour par-dessus (données conservées), désinstallation (données conservées) |
| `npm run test:e2e:shell` | Shell réel : navigation, pont, panneau diagnostics |
| `npm run test:e2e` | Gate complète contre une pile jetable |
| `npm run test:rust` | Allowlist, sidecar, updater, diagnostics |
| `npm run test:scripts` | Scripts de release : politique de build, signature Windows, artefacts/provenance, manifeste d'update, version, **restauration même canal sans rebuild** (promotion croisée, hash/taille refusés, origine API, rollback) |
| `uv run pytest tests/client/test_data_format.py` | Marqueur de format et migrations |

Le test d'installation utilise un `APPDATA` redirigé : il ne touche ni les données ni les
identifiants de l'utilisateur. Le test « ancienne version » utilise une fixture contrôlée, faute
d'installateur antérieur réel.

## 15. Limites et procédure de release

Limites : installateur non signé sans certificat (Authenticode, voir §9, DEC-0129) ; WebView2 requis (bootstrapper embarqué) ;
les identifiants du Gestionnaire d'identifiants Windows ne sont pas effacés à la désinstallation
(suppression manuelle des entrées `StudioOS`) ; pas de tray ; pas d'installation par machine.

Dette connue (P11/P12) :

- L'export de diagnostics ne liste pas les composants optionnels (Graphify, Git).
- Pas de fichier `LICENSE` à la racine : à trancher avant diffusion publique (B3).

Soldé par B3 :

- Le pont du shell sert `workspace.*`, `knowledge.*`, `code_graph.*` et `harness.*`
  via le daemon (vérifié par handshake : capacités négociées) ; la mention
  `not_supported` ne concernait que P10.
- Le crochet NSIS n'arrête plus que le daemon du répertoire d'installation
  (par PID, fail-closed) ; plus aucun daemon de développement tué.
- `boto3`/`botocore`/`s3transfer`/`jmespath` élagués du sidecar (`--exclude-module`,
  `desktop/scripts/build-sidecar.mjs`) : entraînement statique via le provider AWS
  paresseux de `pydantic-settings`, jamais importé à l'exécution (transferts via
  URLs pré-signées + httpx). Sidecar : 73 Mo → 38,9 Mo mesurés ; binaire gelé
  vérifié par handshake `compatible`.

Procédure de release (par tag, sans étape locale — B5) :

1. Signature : rien à faire (DEC-0129, non signé assumé). Si un certificat arrive un jour,
   le stocker dans les secrets `desktop-release` (`WINDOWS_CERT_THUMBPRINT` ou
   `WINDOWS_SIGN_PFX_BASE64` + `WINDOWS_SIGN_PASSWORD`, voir §9) et poser
   `STUDIO_REQUIRE_AUTHENTICODE=1` dans le workflow.
2. Générer la paire minisign hors dépôt ; publier la clé publique via `STUDIO_UPDATER_PUBKEY`.
   L'environnement `desktop-release` porte aussi les variables `STUDIO_DESKTOP_API_URL`
   et, si besoin, `STUDIO_DESKTOP_STORAGE_URL` (origines compilées dans le bundle).
3. Créer et pousser un tag `desktop-vX.Y.Z` égal à la version canonique
   (`desktop/package.json`). Le tag est le seul déclencheur d'une publication.
4. `desktop-release.yml` construit et vérifie le candidat — gate tag = version,
   `npm run version:check`, build Tauri (minisign ; Authenticode pendant le build si
   un certificat existe un jour), `windows-signing.mjs --verify` (rapport, `--require`
   seulement avec certificat), `test:install`, `SHA256SUMS.txt` + `provenance.json` —
   puis le **publie** en pré-release GitHub du tag (`--prerelease --latest=false`) :
   aucune étape locale. Un `workflow_dispatch` ne fait que construire le candidat privé,
   sans publier. Aucun artefact n'est promu d'un canal à l'autre (DEC-0162) ; une
   restauration dans le même canal passe par le manifeste, jamais par un rebuild.

Canaux non signés (DEC-0129, DEC-0162) : `desktop-channels.yml` construit deux
artefacts réels. Un push sur `dev` remplace `desktop-dev` (pre-release,
`--channel dev`) ; un push sur `deploy/flo-laptop` remplace `desktop-prod`
(`--latest`, `--channel prod`). Toute autre branche, y compris en lancement
manuel, est ignorée. La publication reste non destructive : le tag est déplacé
avant l'édition de la release, avec `--force-with-lease` (une course avec une
restauration échoue explicitement), et l'ancienne release reste disponible si
l'opération échoue. Le feed désigne un installeur versionné
(`StudiOS-Setup-<canal>-<version>.exe`) téléversé avant `latest.json`, puis le nom
mobile `StudiOS-Setup-<canal>.exe` : un updater ne lit jamais un feed dont les
octets ne sont pas encore publiés. Seuls l'installeur courant et le précédent
restent versionnés. `desktop-promote.yml` ne sert plus qu'à restaurer un
artefact immuable dans son canal d'origine et refuse toute promotion croisée.

Prod reçoit les origines API/stockage HTTPS de l'environnement GitHub
`desktop-prod`. Dev utilise `http://127.0.0.1:8765` pour API/MCP/dashboard et
`http://127.0.0.1:8766` pour MinIO. Son installeur embarque un snapshot borné des
Dockerfiles et sources serveur ; au démarrage, Tauri lance de façon idempotente
le projet Compose `studio-os-desktop-dev`, applique les migrations puis attend
les healthchecks. L'origine compilée est verrouillée par canal ; un override
utilisateur conservé par une ancienne version est ignoré. Les volumes persistent
entre mises à jour. Docker Desktop est
requis uniquement pour Dev et les ports restent liés au loopback.

Le canal Dev s'installe à côté de Prod : identifiant
`dev.studio-os.desktop-dev`, produit « Studi'OS Desktop Dev », données
`%APPDATA%\StudioOS-Dev` (`STUDIO_CLIENT_CHANNEL=dev` transmis au daemon),
serveur MCP `studio-os-dev` dans les configurations des outils. Les e-mails de
validation de l'instance locale sont écrits sous
`%APPDATA%\StudioOS-Dev\server\mail`.
L'exécutable de Dev a son propre nom (`studio-desktop-dev.exe`) : l'installateur
ferme toute application du même nom, quel que soit son dossier. Une version de Dev
antérieure à ce nom reste fermée par l'installateur de Prod.
À l'inverse, une installation manuelle par-dessus cette ancienne version propose
de la désinstaller d'abord : son désinstalleur ferme encore Prod, après
confirmation. Choisir de ne pas désinstaller l'évite.

Depuis B3, le workflow génère `SHA256SUMS.txt` (GNU `sha256sum -c`) et
`provenance.json` (`studio.release-provenance/v1` : commit, tag, dirty,
versions Desktop/daemon, origine API, outillage) via
`desktop/scripts/release-artifacts.mjs`, et les joint à l'artefact privé :
deux builds du même tag sont fonctionnellement équivalents quand leurs hashes
coïncident pour une provenance identique. Aucun secret n'y figure (garanti par
`test:release-artifacts`).

## 16. Mesures

| Élément | Taille |
|---|---|
| Sidecar (dossier) | 38,9 Mo (73 Mo avant l'élagage AWS de B3 ; 75,4 Mo avant exclusion des outils de développement) |
| Installateur NSIS | 37,6 Mo (pré-élagage : à remesurer au prochain `npm run package`) |
| Installation | 75,9 Mo, 2 064 fichiers (pré-élagage : à remesurer via `npm run test:install`) |

Le SDK AWS complet (modèles de tous les services) n'est plus gelé dans le sidecar
depuis B3 (voir §15) ; les chiffres installateur/installation ci-dessus datent
d'avant l'élagage et seront remesurés à la prochaine release.
