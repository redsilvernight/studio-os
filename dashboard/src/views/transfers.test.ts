/**
 * UI-10 — Fichiers (ex-Transferts) : maquette « Atelier » (DOM-free).
 *
 * GATE : un utilisateur envoie un fichier à une personne en le glissant puis
 * en la choisissant par son nom, sans jamais voir ni saisir d'identifiant.
 * Assertions sur les chaînes produites + lecture statique de transfers.css.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Transfer, TransferConsumption } from "../transfersApi";
import type { TransfersFilterContext } from "../transfersFormat";
import type { components } from "../openapi-schema";
import {
  countTransfersTabs,
  initialTransfersViewState,
  isQuotaFull,
  isTransfersViewDefaultState,
  quotaAvailabilityLine,
  recipientDisplayName,
  resolveInitialTransfersTab,
  senderDisplayName,
  storageCardHtml,
  storageLimitHtml,
  transferCategoryLabel,
  transferRetentionNote,
  transferStatusHtml,
  transferTabOf,
  transfersLoadingHtml,
  transfersPageHtml,
  transfersToolbarHtml,
  transferDrawerBodyHtml,
  uploadModalBodyHtml,
  uploadPageBodyHtml,
  uploadProgressHtml,
  type StudioDirectory,
  type TransfersPageData,
  type UploadDraft,
} from "./transfers";

type MemberRead = components["schemas"]["MemberRead"];

const NOW = new Date("2026-09-15T12:00:00.000Z").getTime();
const PROJECT_ID = "99999999-3333-4333-8333-000000000009";
const TASK_ID = "88888888-4444-4444-8444-000000000008";
const RECIPIENT_ID = "cccccccc-5555-4555-8555-000000000003";
const SENDER_ID = "bbbbbbbb-2222-4222-8222-000000000002";

function member(overrides: Partial<MemberRead> = {}): MemberRead {
  return {
    user_id: RECIPIENT_ID,
    email: "sam@example.test",
    display_name: "Sam",
    status: "active",
    role: "developer",
    granted_by_user_id: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const DIRECTORY: StudioDirectory = {
  members: [
    member(),
    member({ user_id: SENDER_ID, email: "flo@example.test", display_name: "Flo" }),
  ],
  unavailable: null,
};

const NAMES = new Map([
  [RECIPIENT_ID, "Sam"],
  [SENDER_ID, "Flo"],
]);

function transfer(overrides: Partial<Transfer> = {}): Transfer {
  return {
    id: "aaaaaaaa-1111-4111-8111-000000000001",
    transfer_code: "TRF-ABCD1234",
    sender_user_id: SENDER_ID,
    recipient_user_id: RECIPIENT_ID,
    project_id: PROJECT_ID,
    task_id: TASK_ID,
    build_id: null,
    category: "build",
    filename: "maquette-niveau-2.zip",
    object_key: "studio/studio-os/2026/09/aaaa/maquette-niveau-2.zip",
    content_type: "application/zip",
    size_bytes: 48 * 1024 * 1024,
    sha256: "deadbeef",
    content_md5: "YWJjZA==",
    status: "ready",
    expires_at: new Date(NOW + 30 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: new Date(NOW - 3600_000).toISOString(),
    uploaded_at: new Date(NOW - 3000_000).toISOString(),
    downloaded_at: null,
    deleted_at: null,
    ...overrides,
  };
}

const ctx: TransfersFilterContext = {
  now: NOW,
  projectNameById: new Map([[PROJECT_ID, "Jeu Phare"]]),
  taskTitleById: new Map([[TASK_ID, "Refonte UI"]]),
};

function pageData(overrides: Partial<TransfersPageData> = {}): TransfersPageData {
  return {
    transfers: [transfer()],
    state: initialTransfersViewState(),
    ctx,
    userNameById: NAMES,
    projects: [{ id: PROJECT_ID, name: "Jeu Phare" } as TransfersPageData["projects"][number]],
    consumption: { consumed_bytes: 512, quota_bytes: 1024, remaining_bytes: 512, project_id: null } as TransferConsumption,
    tasks: [{ id: TASK_ID, title: "Refonte UI" } as TransfersPageData["tasks"][number]],
    directory: DIRECTORY,
    draft: null,
    expert: false,
    problems: [],
    ...overrides,
  };
}

describe("transfersLoadingHtml", () => {
  it("affiche un squelette accessible, vocabulaire Fichiers", () => {
    const html = transfersLoadingHtml();
    expect(html).toContain("Fichiers");
    expect(html).not.toContain("Transferts");
    expect(html).toContain('role="status"');
  });
});

describe("transfersPageHtml nominal", () => {
  const html = transfersPageHtml(pageData());

  it("titre Fichiers, fichier, état et action primaire unique", () => {
    expect(html).toContain("<h1>Fichiers</h1>");
    expect(html).toContain("maquette-niveau-2.zip");
    expect(html).not.toContain("· TRF-ABCD1234"); // code réservé aux Détails
    expect(html).toContain("Version de test (Build)");
    expect(html).toContain("48 Mio");
    expect(html).toContain("Disponible");
    expect(html).not.toContain("<table>");
    expect(html).toContain('id="transfer-upload-open"');
  });

  it("trois onglets En cours / Disponibles / Historique avec comptes", () => {
    expect(html).toContain("En cours · 0");
    expect(html).toContain("Disponibles · 1");
    expect(html).toContain("Historique · 0");
    expect(html).toContain('role="tablist"');
    expect(html).not.toContain('id="transfers-status"');
  });

  it("expéditeur et destinataire nommés, aucun identifiant en texte visible", () => {
    expect(html).toContain("De Flo");
    expect(html).toContain("Pour Sam");
    expect(html).not.toContain(`>${SENDER_ID}<`);
    expect(html).not.toContain(`>${RECIPIENT_ID}<`);
  });

  it("quota du studio en carte, en barre avec texte, jamais une ligne seule", () => {
    expect(html).toContain("Stockage du studio");
    expect(html).toContain("512 octets sur 1 Kio");
    expect(html).toContain("<progress");
    expect(html).toContain("disponibles");
  });

  it("chaque état est nommé (jamais la couleur seule)", () => {
    expect(transferStatusHtml(transfer({ status: "ready" }), NOW)).toContain("Disponible");
    expect(transferStatusHtml(transfer({ status: "created" }), NOW)).toContain("En attente d'envoi");
    expect(transferStatusHtml(transfer({ status: "downloaded" }), NOW)).toContain("Téléchargé");
  });

  it("signale une expiration déduite", () => {
    const expired = transfer({ status: "ready", expires_at: new Date(NOW - 1000).toISOString() });
    const markup = transferStatusHtml(expired, NOW);
    expect(markup).toContain("Expiré");
    expect(markup).toContain("déduit");
  });

  it("n'expose ni bucket, ni clé S3, ni URL signée dans la liste", () => {
    expect(html).not.toContain("studio/studio-os/2026/09");
    expect(html).not.toContain("X-Amz");
    expect(html).not.toContain("download_url");
  });

  it("lie projet et tâche vers les routes réelles, sans route machine/agent", () => {
    expect(html).toContain(`href="#/projets/${PROJECT_ID}"`);
    expect(html).toContain(`href="#/taches/${TASK_ID}"`);
    expect(html).not.toMatch(/#\/reglages\/appareils\//);
    expect(html).not.toMatch(/#\/equipe-ia\//);
  });

  it("ne contient aucun style ni handler inline (CSP)", () => {
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toContain("javascript:");
  });

  it("propose un téléchargement adossé à l'endpoint réel, erreur affichée à l'endroit du clic", () => {
    expect(html).toContain("data-transfer-download");
    expect(html).toContain("Télécharger");
    expect(html).toContain("data-transfer-download-error");
  });

  it("n'expose aucune action de cycle de vie sans endpoint", () => {
    for (const forbidden of ["Réessayer", "Renvoyer", "Partager", "Prolonger", "Révoquer"]) {
      expect(html).not.toContain(`>${forbidden}<`);
    }
    expect(html).not.toMatch(/data-transfer-(cancel|retry|share|revoke|extend)/);
  });

  it("maquette E6 : sous-titre, un seul « Envoyer un fichier » actionnable, envoi sur la page", () => {
    expect(html).toContain("Ce que vous avez envoyé ou reçu.");
    expect(html).not.toContain("Envoyez un fichier à une personne");
    expect(html).toContain("Déposez des fichiers ici");
    expect(html).toContain("parcourir");
    expect(html).toContain("Destinataire");
    expect(html.match(/id="transfer-upload-open"/g)).toHaveLength(1);
    expect(html).toContain('type="submit">Envoyer le fichier<');
    expect(html).not.toContain("affiché sur");
  });

  it("ligne compacte : De · Pour · projet · taille · quand, puis note 7 jours", () => {
    expect(html).toContain("De Flo · Pour Sam");
    expect(html).toContain("Jeu Phare");
    expect(html).toContain("supprimé automatiquement au bout de 7 jours");
  });
});

describe("transfersPageHtml états", () => {
  it("état vide : composant partagé + CTA d'envoi uniquement", () => {
    const html = transfersPageHtml(pageData({ transfers: [], projects: [] }));
    expect(html).toContain("Aucun fichier");
    expect(html).not.toContain("transfers-empty-upload");
    expect(html.match(/id="transfer-upload-open"/g)).toHaveLength(1);
    expect(html).toContain('role="status"');
    expect(html).not.toContain("transfers-toolbar");
  });

  it("aucun résultat : état dédié, onglets conservés", () => {
    const html = transfersPageHtml(
      pageData({ state: { ...initialTransfersViewState(), query: "introuvable" } }),
    );
    expect(html).toContain("Aucun fichier ne correspond");
    expect(html).toContain('role="tablist"');
  });

  it("signale des données secondaires partielles sans casser la liste", () => {
    const html = transfersPageHtml(pageData({ problems: ["projets indisponibles (HTTP 500)"] }));
    expect(html).toContain("Données partielles");
    expect(html).toContain("maquette-niveau-2.zip");
  });

  it("signale un annuaire ou un quota indisponible sans inventer", () => {
    const html = transfersPageHtml(
      pageData({
        consumption: null,
        directory: { members: [], unavailable: "Annuaire des membres indisponible." },
        problems: ["quota indisponible (HTTP 500)", "Annuaire des membres indisponible."],
      }),
    );
    expect(html).toContain("Quota indisponible pour le moment");
    expect(html).toContain("Annuaire des membres indisponible");
  });
});

describe("onglets", () => {
  const all = [
    transfer({ id: "a", status: "created", uploaded_at: null }),
    transfer({ id: "b", status: "uploading", uploaded_at: null }),
    transfer({ id: "c", status: "ready" }),
    transfer({ id: "d", status: "downloaded" }),
    transfer({ id: "e", status: "ready", expires_at: new Date(NOW - 1000).toISOString() }),
    transfer({ id: "f", status: "deleted" }),
  ];

  it("répartit created/uploading, ready/downloaded, expirés/supprimés", () => {
    expect(transferTabOf(all[0]!, NOW)).toBe("ongoing");
    expect(transferTabOf(all[1]!, NOW)).toBe("ongoing");
    expect(transferTabOf(all[2]!, NOW)).toBe("available");
    expect(transferTabOf(all[3]!, NOW)).toBe("available");
    expect(transferTabOf(all[4]!, NOW)).toBe("history");
    expect(transferTabOf(all[5]!, NOW)).toBe("history");
  });

  it("compte chaque onglet", () => {
    expect(countTransfersTabs(all, NOW)).toEqual({ ongoing: 2, available: 2, history: 2 });
  });

  it("l'état par défaut est Disponibles, réinitialisable", () => {
    expect(initialTransfersViewState().tab).toBe("available");
    expect(isTransfersViewDefaultState(initialTransfersViewState())).toBe(true);
    expect(
      isTransfersViewDefaultState({ ...initialTransfersViewState(), tab: "history" }),
    ).toBe(false);
  });

  it("En cours est sélectionné à l'ouverture s'il n'est pas vide", () => {
    expect(resolveInitialTransfersTab(all, NOW)).toBe("ongoing");
    expect(resolveInitialTransfersTab([all[2]!], NOW)).toBe("available");
    expect(resolveInitialTransfersTab([], NOW)).toBe("available");
  });
});

describe("quota et limite (E6)", () => {
  const FULL: TransferConsumption = {
    project_id: null,
    consumed_bytes: 1024,
    quota_bytes: 1024,
    remaining_bytes: 0,
    plan_storage_used_bytes: 0,
  };

  it("la carte Stockage du studio est toujours visible et nomme les volumes", () => {
    const html = transfersPageHtml(pageData());
    expect(html).toContain("Stockage du studio");
    expect(html).toContain("512 octets sur 1 Kio");
    expect(html).toContain("<progress");
  });

  it("quota indisponible : carte conservée, motif signalé, rien de deviné", () => {
    const html = transfersPageHtml(pageData({ consumption: null }));
    expect(html).toContain("Stockage du studio");
    expect(html).toContain("Quota indisponible pour le moment");
  });

  it("stockage plein : écriture refusée, lecture et export toujours permis", () => {
    const html = transfersPageHtml(pageData({ consumption: FULL }));
    expect(html).toContain("Stockage plein : 1 Kio sur 1 Kio");
    expect(html).toContain("Les nouveaux envois sont refusés.");
    expect(html).toContain("toujours ouvrir, télécharger et exporter");
    expect(html).toContain("Voir l'abonnement");
    expect(html).toContain("Libérer de l'espace");
    expect(storageLimitHtml(FULL)).toContain('role="status"');
    expect(storageLimitHtml(pageData().consumption)).toBe("");
  });

  it("stockage plein : le bouton d'envoi reste annoncé mais désactivé", () => {
    const html = transfersPageHtml(pageData({ consumption: FULL }));
    expect(html).toContain('id="transfer-upload-open" disabled aria-disabled="true"');
  });

  it("un quota nul ou absent ne bloque jamais l'envoi", () => {
    expect(isQuotaFull(null)).toBe(false);
    expect(isQuotaFull({ ...FULL, quota_bytes: 0, remaining_bytes: 0 })).toBe(false);
    expect(isQuotaFull(FULL)).toBe(true);
  });

  it("la carte distingue le quota d'un projet", () => {
    expect(storageCardHtml({ ...FULL, project_id: PROJECT_ID })).toContain("Stockage du projet");
  });
});

describe("noms des personnes", () => {
  it("expéditeur nommé, inconnu = repli générique sans UUID", () => {
    expect(senderDisplayName(transfer(), NAMES)).toBe("Flo");
    expect(senderDisplayName(transfer(), new Map())).toBe("Un membre de l'équipe");
  });

  it("destinataire : Toute l'équipe par défaut, sinon un nom", () => {
    expect(recipientDisplayName(transfer({ recipient_user_id: null }), NAMES)).toBe("Toute l'équipe");
    expect(recipientDisplayName(transfer(), NAMES)).toBe("Sam");
    expect(recipientDisplayName(transfer(), new Map())).toBe("Un membre de l'équipe");
  });

  it("vocabulaire des catégories et conservation", () => {
    expect(transferCategoryLabel("build")).toBe("Version de test (Build)");
    expect(transferCategoryLabel("temporary")).toBe("Temporaire");
    expect(transferRetentionNote("temporary")).toContain("7 jours");
    expect(transferRetentionNote("build")).toContain("30 jours");
  });
});

describe("toolbar", () => {
  it("recherche et filtres locaux, options françaises, sans compteur", () => {
    const html = transfersToolbarHtml([transfer()], initialTransfersViewState(), 1, ctx);
    expect(html).toContain('role="search"');
    expect(html).toContain("Toutes catégories");
    expect(html).toContain("Version de test (Build, 30 jours)");
    expect(html).toContain("Tous les projets");
    expect(html).toContain("Jeu Phare");
    expect(html).not.toContain("affiché sur");
    expect(html).not.toContain("recherche et filtres locaux");
    expect(html).toContain('<option value="all" selected>');
  });
});

describe("transferDrawerBodyHtml", () => {
  const html = transferDrawerBodyHtml(transfer(), ctx, NAMES);

  it("informations métier prioritaires, en français, personnes nommées", () => {
    expect(html).toContain("maquette-niveau-2.zip");
    expect(html).toContain("Catégorie");
    expect(html).toContain("Envoyé par");
    expect(html).toContain("Flo");
    expect(html).toContain("Pour");
    expect(html).toContain("Sam");
    expect(html).toContain("Expiration");
  });

  it("mentionne la conservation du fichier", () => {
    expect(transferDrawerBodyHtml(transfer({ category: "temporary" }), ctx, NAMES)).toContain(
      "supprimé automatiquement au bout de 7 jours",
    );
  });

  it("mode Simple : aucune information technique, aucun identifiant", () => {
    expect(html).not.toContain("<details");
    expect(html).not.toContain("Détails techniques");
    expect(html).not.toContain("studio/studio-os/2026/09");
    expect(html).not.toContain("deadbeef");
    expect(html).not.toContain(SENDER_ID);
    expect(html).not.toContain(RECIPIENT_ID);
  });

  it("mode Expert : détails techniques repliés, droits rappelés", () => {
    const expert = transferDrawerBodyHtml(transfer(), ctx, NAMES, null, true);
    expect(expert).toContain("<details");
    expect(expert).toContain("Détails techniques");
    expect(expert).toContain("Référence de stockage");
    expect(expert).toContain("deadbeef");
    expect(expert).toContain("La suppression est réservée à l'expéditeur et aux administrateurs");
    expect(expert).toContain("Annulation, prolongation et renvoi ne sont pas proposés");
  });

  it("n'expose le téléchargement que pour un fichier disponible", () => {
    expect(html).toContain("data-transfer-download");
    const draft = transferDrawerBodyHtml(transfer({ status: "created", uploaded_at: null }), ctx, NAMES);
    expect(draft).toContain("Téléchargement indisponible");
    expect(draft).not.toContain("data-transfer-download");
  });

  it("affiche « Téléchargé le » avec downloaded_at, « — » sinon", () => {
    const stamped = transfer({
      status: "downloaded",
      downloaded_at: new Date(NOW).toISOString(),
    });
    expect(transferDrawerBodyHtml(stamped, ctx, NAMES)).toContain("Téléchargé le");
    expect(transferDrawerBodyHtml(stamped, ctx, NAMES)).not.toContain("<dt>Téléchargé le</dt><dd>—</dd>");
    expect(transferDrawerBodyHtml(transfer(), ctx, NAMES)).toContain("<dt>Téléchargé le</dt><dd>—</dd>");
  });
});

describe("uploadModalBodyHtml", () => {
  const html = uploadModalBodyHtml(pageData().projects, pageData().consumption, DIRECTORY, pageData().tasks, null);

  it("glisser-déposer + bouton clavier, quota en barre", () => {
    expect(html).toContain("data-dropzone");
    expect(html).toContain("Glissez un fichier ici");
    expect(html).toContain("Choisissez un fichier");
    expect(html).toContain('type="file"');
    expect(html).toContain("<progress");
    expect(html).toContain("disponibles");
  });

  it("destinataire par nom, Toute l'équipe par défaut, aucun identifiant à saisir", () => {
    expect(html).toContain("Pour qui ?");
    expect(html).toContain("Toute l'équipe");
    expect(html).toContain(">Sam<");
    expect(html).toContain(">Flo<");
    expect(html).not.toContain("Identifiant du compte");
    expect(html).not.toContain(`>${RECIPIENT_ID}<`);
    expect(html).not.toMatch(/name="recipient_user_id"[^>]*type="text"/);
    expect(html).toContain('type="submit">Envoyer le fichier<');
  });

  it("tâche facultative et catégorie au vocabulaire Atelier", () => {
    expect(html).toContain('name="task_id"');
    expect(html).toContain("Aucune (ne pas lier de tâche)");
    expect(html).toContain("Refonte UI");
    expect(html).toContain("Version de test (Build, 30 jours)");
  });

  it("reprise : réessai prévu, brouillon restauré", () => {
    expect(html).toContain("data-upload-retry");
    expect(html).toContain("Reprendre l'envoi");
    const draft: UploadDraft = {
      recipientId: RECIPIENT_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      category: "temporary",
      fileName: "notes.pdf",
    };
    const resumed = uploadModalBodyHtml(pageData().projects, pageData().consumption, DIRECTORY, pageData().tasks, draft);
    expect(resumed).toContain("Dernier fichier : notes.pdf");
    expect(resumed).toContain("selected");
  });

  it("annuaire indisponible : signalé, diffusion conservée", () => {
    const html = uploadModalBodyHtml(pageData().projects, null, { members: [], unavailable: "Annuaire indisponible." }, [], null);
    expect(html).toContain("Annuaire indisponible");
    expect(html).toContain("Toute l'équipe");
    expect(html).toContain("Quota indisponible pour le moment");
  });

  it("gère l'absence de projets sans casser le formulaire", () => {
    const html = uploadModalBodyHtml([], null, DIRECTORY, [], null);
    expect(html).toContain("fichiers du studio");
    expect(html).toContain('type="file"');
  });
});

describe("uploadPageBodyHtml", () => {
  const html = uploadPageBodyHtml(pageData().projects, pageData().consumption, DIRECTORY, null);

  it("un seul choix de fichier, quota nommé, envoi réel", () => {
    expect(html.match(/type="file"/g)).toHaveLength(1);
    expect(html).toContain('name="file"');
    expect(html).toContain("Déposez des fichiers ici");
    expect(html).toContain('type="submit">Envoyer le fichier<');
    expect(html).toContain("data-upload-retry");
  });

  it("seul le destinataire est demandé, par nom ; ni projet ni conservation", () => {
    expect(html).toContain("Destinataire");
    expect(html).toContain("Choisi par son nom, jamais par un identifiant.");
    expect(html).toContain("Toute l'équipe");
    for (const absent of ["Pour qui ?", "Projet (facultatif)", "Conserver", "Jeu Phare", 'name="project_id"', 'name="category"']) {
      expect(html).not.toContain(absent);
    }
  });

  it("quota indisponible : signalé, jamais deviné", () => {
    expect(quotaAvailabilityLine(null)).toContain("sera revérifié avant l'envoi");
    expect(quotaAvailabilityLine(pageData().consumption)).toContain("disponibles sur");
    expect(storageCardHtml(null)).toContain("Quota indisponible pour le moment");
    expect(storageCardHtml({ ...pageData().consumption!, consumed_bytes: 0 })).toContain("0 Mio sur");
  });

  it("brouillon restauré dans la carte", () => {
    const draft: UploadDraft = {
      recipientId: RECIPIENT_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      category: "temporary",
      fileName: "notes.pdf",
    };
    const resumed = uploadPageBodyHtml(pageData().projects, pageData().consumption, DIRECTORY, draft);
    expect(resumed).toContain("Dernier fichier : notes.pdf");
    expect(resumed).toContain("selected");
  });
});

describe("uploadProgressHtml", () => {
  it("n'affiche un pourcentage que lorsque des octets sont réellement mesurés", () => {
    expect(uploadProgressHtml({ phase: "hashing", uploadedBytes: 0, totalBytes: 100 })).not.toContain("<progress");
    const uploading = uploadProgressHtml({ phase: "uploading", uploadedBytes: 50, totalBytes: 100 });
    expect(uploading).toContain("50 %");
    expect(uploading).toContain("<progress");
    expect(uploadProgressHtml({ phase: "done", uploadedBytes: 100, totalBytes: 100 })).toContain("Envoyé.");
  });
});

describe("échappement", () => {
  it("échappe un nom de fichier hostile", () => {
    const html = transfersPageHtml(pageData({ transfers: [transfer({ filename: "<script>alert(1)</script>" })] }));
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("échappe un nom de membre hostile", () => {
    const hostile = new Map([[RECIPIENT_ID, "<img src=x onerror=alert(1)>"]]);
    const html = transfersPageHtml(pageData({ userNameById: hostile }));
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });
});

describe("transfers.css", () => {
  const css = readFileSync(join(__dirname, "transfers.css"), "utf-8");

  it("prévoit dropzone, carte d'envoi, mobile 375, réduction de mouvement et aucun global", () => {
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain(".transfer-dropzone");
    expect(css).toContain(".transfer-send-card");
    expect(css).toContain(".transfer-row");
    expect(css).not.toContain("body {");
  });

  it("aucune couleur ni radius en dur (tout vient de src/ds via var())", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/border-radius\s*:\s*[^v\s]/);
    expect(css).toContain("var(--ds-radius-");
  });
});
