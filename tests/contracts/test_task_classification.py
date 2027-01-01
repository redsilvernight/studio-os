"""Deterministic kind and size of a task: no guess when the evidence is thin."""

from __future__ import annotations

import pytest
from studio_contracts.completion import WorkKind
from studio_contracts.improvements import TaskKind, TaskSize, classify_task, task_size

SERVER = ["services/api/src/app/routers/tasks.py", "tests/api/test_tasks.py"]
SCREEN = ["dashboard/src/views/home.ts", "dashboard/src/home.css", "docs/home.md"]


@pytest.mark.parametrize(
    ("title", "files", "work", "expected"),
    [
        ("Corriger l’écran Équipe", SCREEN, "code", TaskKind.FIX),
        ("Hotfix : anti-flap", [], None, TaskKind.FIX),
        ("Régression au démarrage", [], None, TaskKind.FIX),
        ("Auditer les droits", SERVER, "code", TaskKind.AUDIT),
        ("Comprendre la lenteur", SERVER, "diagnostic", TaskKind.AUDIT),
        ("Rédiger le guide", [], None, TaskKind.DOCUMENTATION),
        ("Déployer la v2", [], "operation", TaskKind.RELEASE),
        ("Accueil", SCREEN, "code", TaskKind.SCREEN),
        ("Filtrer les tâches", SERVER, "code", TaskKind.API),
        ("Réserves physiques", ["game/store.gd", "game/store.tscn"], None, TaskKind.GAME),
        ("Couverture", ["tests/test_a.py"], None, TaskKind.CODE),
        ("Décor de la ville", ["art/a.png", "art/b.png", "art/list.json"], None, TaskKind.ASSET_2D),
        ("Camion", ["models/truck.glb"], None, TaskKind.ASSET_3D),
        ("Ambiance", ["audio/rain.ogg"], None, TaskKind.SOUND),
        ("Ajouter MySQL", ["a.md", "infra/a.yml.example"], "code", TaskKind.INFRA),
        ("Scénarios", ["tests/test_a.py", "docs/a.md"], None, TaskKind.CODE),
        ("Inventaire des comptes", ["docs/a.md"], None, TaskKind.AUDIT),
        ("Carnet", ["docs/a.md"], None, TaskKind.DOCUMENTATION),
        ("P01-audit : auditer les droits", SERVER, "code", TaskKind.AUDIT),
        ("Écran Équipe : corriger le menu", [], None, TaskKind.FIX),
        ("Ajouter des tests de régression", ["a/tool.py"], None, TaskKind.CODE),
        ("Formulaire de signalement de bug", SCREEN, None, TaskKind.SCREEN),
        ("Table et documentation", ["a/tool.py"], None, TaskKind.CODE),
        ("Décor", ["a/door.gd", "a/door.gd.uid", "claude-lock.json"], None, TaskKind.GAME),
        ("Inventaire du jeu", ["game/ui/bag.gd"], None, TaskKind.AUDIT),
        ("Sac du joueur", ["game/ui/bag.gd"], None, TaskKind.SCREEN),
        ("Kiosque", ["ha/dashboards/hub.yaml"], None, TaskKind.SCREEN),
        ("Image", ["Dockerfile", "deploy/run.py"], None, TaskKind.INFRA),
        ("Voix", ["a/brain.py", "a/voice.yaml", "a/b.py", "a/c.yaml"], None, TaskKind.CODE),
        ("P04 — Exécuter le benchmark des modes", ["a/tool.py"], None, TaskKind.AUDIT),
        ("Mesurer la latence", ["a/tool.py"], None, TaskKind.AUDIT),
        ("Mesure de la latence", ["a/tool.py"], None, TaskKind.AUDIT),
        ("Lancer benchmark", ["a/tool.py"], None, TaskKind.AUDIT),
        ("Corriger la fuite et mesurer le gain", ["a/tool.py"], None, TaskKind.FIX),
        ("Mesurer et corriger la latence", ["a/tool.py"], None, TaskKind.UNKNOWN),
        ("Vie du joueur", ["game/components/health.gd"], None, TaskKind.GAME),
        ("Contrat", ["api/openapi.yaml", "api/routes/a.py"], None, TaskKind.API),
        ("Export", ["a.gd", "export.toml"], None, TaskKind.UNKNOWN),
        # Nothing to go by, or contradictory evidence.
        ("Tutoriel", [], "code", TaskKind.UNKNOWN),
        ("Audit et corrections", SCREEN, "code", TaskKind.UNKNOWN),
        ("Auditer et publier", SERVER, "code", TaskKind.UNKNOWN),
        (
            "Données",
            ["tools/a.py", *(f"data/{n}.json" for n in range(9))],
            "code",
            TaskKind.UNKNOWN,
        ),
        ("Compte", [SERVER[0], SCREEN[0]], "code", TaskKind.UNKNOWN),
        ("Catalogue", ["docs/a.md", "library/core"], None, TaskKind.UNKNOWN),
        ("Prefixe", ["Makefile"], "code", TaskKind.UNKNOWN),
    ],
)
def test_kind(title: str, files: list[str], work: WorkKind | None, expected: TaskKind) -> None:
    assert classify_task(title, files, work) is expected


def test_size_follows_distinct_files_and_stays_unknown_without_any() -> None:
    sizes = [task_size([f"{n}.py" for n in range(count)]) for count in (0, 1, 3, 4, 10, 11)]
    small, medium = TaskSize.SMALL, TaskSize.MEDIUM
    assert sizes == [TaskSize.UNKNOWN, small, small, medium, medium, TaskSize.LARGE]
    assert task_size(["a.py"] * 9) is small
