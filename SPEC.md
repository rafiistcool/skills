# SPEC.md — Rafi Stack (`rafistack`)

* **Fassung:** 4 (überarbeitet nach Strategiewechsel auf Vendoring & Port-Einheitsbasis)
* **Stand:** 2026-12-06
* **Plugin-Slug / Repo-Name:** `rafistack` (Anzeigename: **Rafi Stack**)
* **Ziel-Harnesses:** Antigravity *(aktueller Hauptfokus)*, Claude Code, Codex — jeweils unter **T3 Code**
* **Nachtrag 2026-12-27:** Die Ticket-Queue (`queue`, `tools/queue`, Merge-Stufen) wurde entfernt. Die Abschnitte dazu beschreiben den früheren Stand.
* **Sprache:** Alle Skill-Texte, Playbooks, Skripte und Repo-Dokumentationen auf **Englisch**; persönliche Ausgabesprache (z. B. Deutsch) über lokale Nutzer-Config

---

## 1. Zielbild & Grundsätze

**Rafi Stack** bündelt den `pstack`-Ausführungsapparat, ausgewählte Planungs-Skills von Matt Pocock und drei eigene Orchestrierungs-Skills in einem eigenständigen, weitergebbaren Plugin-Repository.

* **Hohe Autonomie:** Etwa 70–90 % der Entwicklungsarbeit laufen autonom über **Linear**. Der Mensch greift primär beim initialen **Grilling** und bei eskalierten Blockern (`needs-human`) ein.
* **Checks vor Prosa:** Regeln sollen möglichst als deterministische Prüfungen im Repo (Typen, Linter, Tests, Hooks) oder in Code (`tools/`) statt als unstrukturierter Prompt-Text landen. Text bleibt nur erhalten, wenn er nachweislich Wirkung zeigt.
* **Vendoring statt Auto-Update:** Alle Fremd-Skills liegen als nachvollziehbare Kopie im eigenen Repo. Aktualisierungen erfolgen bewusst und selektiv über `sources.json`, nicht automatisch.
* **Erst Originale prüfen, dann erweitern:** Vor eigenen Skills und vor dem Text-Audit laufen die unveränderten Originale einmal durch einen echten Produktiv-Task in Antigravity.
* **Scope-Grenze:** Ein eigener Design-Router (z. B. für externe Design-Skills) ist bewusst verschoben und kein Bestandteil dieser Fassung.

---

## 2. Quellen, Umfang & Lizenzierung

Alle Upstream-Komponenten werden im Ausgangszustand unverändert übernommen und in `sources.json` pro Skill mit Quelle, Ausgangs-Commit und Änderungsstatus (`modified: false | true`) protokolliert.

| Quelle | Repository & Referenz-Commit | Übernommener Umfang | Lizenz |
| --- | --- | --- | --- |
| **pstack-claude (Port)** | [github.com/michael-denyer/pstack-claude](https://github.com/michael-denyer/pstack-claude) (`0f3d74b`, 2026-12-03) — einheitliche Basis für alle drei Harnesses | 44 Skills, 24 Prinzipien, 22 Playbooks, 4 Agenten, Hooks, `models.json`, `tools/` | MIT |
| **Original pstack** *(Referenz)* | [github.com/cursor/plugins/tree/main/pstack](https://github.com/cursor/plugins/tree/main/pstack) (`ee0b0d8`) | Nur Abgleich-Referenz (Port-Stand entspricht 2026-11-24; seither 2 Änderungen an `/statechart` für Lean 4) | MIT |
| **Matt Pocock Skills** | [github.com/mattpocock/skills](https://github.com/mattpocock/skills) (`1f8d61c`, 2026-12-03) | 9 Skills: `grill-me`, `to-spec`, `to-tickets`, `improve-codebase-architecture`, `retro`, `handoff` + nachgeladene `grilling`, `codebase-design`, `writing-for-agents` | MIT |
| **Rafi Stack (Eigenentwicklung)** | dieses Repo | 3 Skills: `setup`, `queue`, `debrief` + CLI-Tooling in `tools/` | MIT *(Vorschlag)* |

* **Gesamtumfang initial:** 80 Skills (44 Port + 24 Prinzipien + 9 Matt + 3 eigene) zuzüglich 22 Playbooks, 4 Agenten, Hooks und Tooling.
* **Bewusste Wahl bei Matt:** Es wird das reine **`grill-me`** ohne `grill-with-docs` übernommen, um keinen Dokumentations-Bloat (`GLOSSARY.md`, ADRs) in Ziel-Repos zu erzeugen.
* **Lizenzpflicht:** Die MIT-Lizenztexte und Copyright-Vermerke beider Upstream-Quellen bleiben unverändert erhalten (`LICENSE-PSTACK`, `LICENSE-PSTACK-CLAUDE`, `LICENSE-MATT-POCOCK` plus eigene `LICENSE`).

---

## 3. Repository-Struktur & Verteilung

Die Skills müssen **flach** in einem Verzeichnis liegen, da `pstack`-Skills über relative Pfade aufeinander verweisen.

```text
rafistack/
├── plugins/
│   └── rafistack/
│       ├── skills/              # Alle 80 Skills flach (Port + Matt + Eigen)
│       ├── agents/              # 4 Agenten aus dem Port (inkl. worker.md)
│       ├── hooks/               # Globale Guardrail-Hooks & Templates
│       └── models.json          # Rollen-Modell-Mapping
├── tools/                       # Port-Build-Skripte + eigener Queue-Runner (tools/queue)
├── sources.json                 # Herkunft, Commit-Hash, modified-Flag je Skill
├── LICENSE                      # Eigene Lizenz
├── LICENSE-PSTACK
├── LICENSE-PSTACK-CLAUDE
├── LICENSE-MATT-POCOCK
└── SPEC.md
```

### Installation & Harness-Unterstützung

* **Verteilungsweg:** Getrennte Installation pro Harness (Antigravity, Claude Code, Codex) über die Build-/Installationsskripte des Repos — **nicht** über die externe `skills`-CLI.
* **Multi-Format-Ziel:** Das Repo übernimmt den Multi-Harness-Build-Aufbau aus `pstack-claude`, angepasst auf den Plugin-Namen `rafistack` und die zusätzlichen Skills *(Funktion mit 80 Skills und neuem Namen ist in Schritt 3 zu verifizieren)*.

---

## 4. Konfiguration

Die Konfiguration trennt strikt zwischen gemeinsamem Projekt-Kontext im Git und persönlichen Vorlieben auf der Maschine.

| Datei | Ort | Eingecheckt? | Zweck |
| --- | --- | --- | --- |
| **`.agents/toolkit.json`** | Ziel-Repo | Ja | Projektweite Einstellungen für alle Harnesses: Linear-Mapping, Merge-Stufe, Parallelitätslimit, Test-/Lint-/Build-Befehle, projektbezogene Sprach-Checks. |
| **`.agents/toolkit.local.json`** | Ziel-Repo | Nein (`.gitignore`) | Optionale lokale Überschreibungen pro Projekt (z. B. abweichendes Harness oder reduzierte Parallelität). |
| **`~/.config/rafistack/config.json`** | Nutzer-Home | Nein | Globale Nutzer-Einstellungen: Ausgabesprache (z. B. `de`), bevorzugtes Standard-Harness, persönliche Modell-Overrides, globale Schutz-Hooks. |

### Schema-Entwurf für `.agents/toolkit.json`

```json
{
  "plugin": "rafistack",
  "tracker": {
    "provider": "linear",
    "team": "ENG",
    "labels": {
      "ready": "ready-for-agent",
      "blocked": "needs-human"
    }
  },
  "queue": {
    "maxConcurrentSpecs": 1,
    "maxConcurrentTickets": 5,
    "defaultMergeLevel": "B",
    "harness": "antigravity"
  },
  "commands": {
    "test": "",
    "testFast": "",
    "lint": "",
    "typecheck": "",
    "build": ""
  },
  "checks": {
    "languageChecks": []
  }
}
```

---

## 5. Workflow & Merge-Stufen

### End-to-End-Ablauf

1. **Planung (Mensch im Loop, eine Session):** `grill-me` → `to-spec` → `to-tickets`. Ergebnis ist eine Spec mit vertikalen Issues und Blocking-Edges in **Linear**. Bereite Tickets erhalten das Label `ready-for-agent`.
2. **Autonome Abarbeitung (`queue`):** Verarbeitet **maximal eine Spec gleichzeitig** und bis zu **5 parallele Tickets** (1 Linear-Issue = 1 PR).
3. **Ausführung im Worker (`poteto-mode` / `worker.md`):** Jeder Ticket-Worker arbeitet isoliert, stellt keine Rückfragen, verifiziert seine Änderungen gegen echte Befehle und öffnet einen `ready`-PR.
4. **Integration (Merge-Gate):** Die Queue prüft die Bedingungen der konfigurierten Merge-Stufe und integriert PRs **seriell**, um Merge-Race-Conditions auf dem Ziel-Branch zu vermeiden.
5. **Eskalation:** Scheitern Verifikation, Review-Gate, Rebase oder maximale Retries, setzt die Queue das Label `needs-human` und hinterlässt eine kompakte Diagnose am Issue/PR.
6. **Nachbereitung (`debrief`):** Nach Abschluss von Spec oder Batch werden Reibungspunkte ausgewertet und in Checks, Hooks oder Skill-Anpassungen überführt.

### Merge-Stufen

| Stufe | Verhalten | Verantwortung | Einsatz |
| --- | --- | --- | --- |
| **Stufe A** *(Merge-bereit)* | PR wird `ready` geöffnet und verifiziert; Mensch mergt manuell. | Worker (entspricht Standard im Port `autopilot-full`) | Kritische Änderungen, Migrationen, manuelle Endabnahme |
| **Stufe B** *(Standard)* | Automatisches Mergen nach bestandenen Gates (CI grün, Pflicht-Checks & Review-Gate bestanden, konfliktfreier Rebase). | **Queue-Runner** (Worker bleibt auf Stufe A) | Standard für normalen autonomen Betrieb |
| **Stufe C** *(Direkt / Minimal-Gate)* | Automatisches Mergen nach Basis-Checks (Build/Tests grün) ohne zusätzliches Review-Gate. | Queue-Runner | Nur explizit freigegebene Routine-/Low-Risk-Batches |

> **Architektur-Regel:** Worker bleiben standardmäßig auf **Stufe A**, sodass `worker.md` aus dem Port kaum verändert werden muss. Erst `tools/queue` setzt Stufe B oder C seriell nach Abschluss der Worker durch.

---

## 6. Hooks & Guardrails

Hooks werden nach Reichweite getrennt, damit Sicherheit überall gilt und Projekt-Checks nicht fremde Repos stören:

* **Global (Maschinen-Ebene / Plugin-Defaults):** Destruktive Schutzregeln — z. B. Blockieren von `git reset --hard`, Force-Push auf geschützte Branches, Löschen fremder Branches oder unbestätigten destruktiven Shell-Operationen.
* **Pro Projekt (via `setup` in `.agents/toolkit.json` & Repo-Hooks):** Sprach- und Stack-spezifische Checks (z. B. Formatter, Linter, schnelles Typechecking, Pre-Commit-/Pre-Push-Checks).
* **Portabilitätsregel:** Wenn ein Harness einen nativen Lifecycle-Hook (z. B. Pre-Tool / Post-Edit) nicht unterstützt, fällt `setup` auf Git-Hooks oder verbindliche Verify-Befehle im Repo zurück *(konkrete Hook-Fähigkeiten von Antigravity und Codex sind vor dem Bau von `setup` zu prüfen)*.

---

## 7. Die drei eigenen Skills (in Bau-Reihenfolge)

### Skill 1: `setup`

Richtet ein Ziel-Repository einmalig für `rafistack` ein und ersetzt den bisherigen Verweis auf `/setup-matt-pocock-skills` in `to-spec` und `to-tickets`.

* **Erkennung:** Liest Stack, Paketmanager, vorhandene Skripte (`test`, `lint`, `typecheck`, `build`) und existierende Git-Hooks automatisch aus.
* **Abfrage (nur Fehlendes):** Linear-Team/Labels, gewünschte Merge-Stufe (Default `B`), primäres Harness, gewünschte projektbezogene Sprach-Checks.
* **Ausgabe:** Erzeugt/aktualisiert `.agents/toolkit.json`, prüft `.gitignore` für `.agents/toolkit.local.json`, verweist bei Bedarf auf globale Config `~/.config/rafistack/config.json` und schlägt passende Projekt-Hooks erst nach expliziter Freigabe vor.
* **Idempotenz:** Erneutes Ausführen aktualisiert bestehende Werte sauber, ohne manuelle Anpassungen stillschweigend zu überschreiben.

### Skill 2: `queue`

Steuert die autonome Abarbeitung der Linear-Queue als Kombination aus **deterministischem CLI-Skript (`tools/queue`)** und **dünnem `/queue`-Skill** zur Steuerung und Statusabfrage.

* **Zustandslogik im Skript (`tools/queue`):**
  * Zieht unblocked Issues der aktiven Spec mit Label `ready-for-agent` aus Linear.
  * Erzwingt Limits: max. 1 aktive Spec, max. 5 parallele Ticket-Runs.
  * Isoliert jeden Run (Branch/Worktree-Handling abgestimmt auf T3 Code) und startet pro Ticket eine frische Harness-Session im `poteto-mode` *(konkreter Headless-/CLI-Startmechanismus pro Harness wird nach Schritt 4 festgelegt)*.
  * Sammelt Exit-Status, PR-URL und Run-Logs; mergt fertige PRs seriell gemäß konfigurierter Merge-Stufe (Default `B`).
  * Setzt bei Fehlschlag oder erschöpften Retries das Label `needs-human` und protokolliert Ursache sowie letzten fehlgeschlagenen Check.
* **Skill-Schicht (`/queue`):** Startet, pausiert, prüft Status (`status`), resumet oder zeigt morgens eine kompakte Übersicht über gemergte PRs und `needs-human`-Fälle.

### Skill 3: `debrief`

Führt perspektivisch die drei zunächst nebeneinander laufenden Rückblick-Skills **`retro`** (Matt), **`reflect`** und **`correct`** (Port) in einem konsistenten Nachbereitungs-Flow zusammen.

* **Evidenz-Pflicht:** Wertet nur belegbare Reibung aus abgeschlossenen Sessions/Queue-Logs aus (fehlgeschlagene Checks, Korrekturschleifen, `needs-human`-Fälle, rote CI); verwirft ungeprüfte Allgemeinplätze.
* **Eskalationsreihenfolge (höchster Hebel zuerst):**
  1. **Repo-Mechanik:** Typen, Architektur, Linter, Regressionstests, Projekt-Hooks.
  2. **Harness-Automatisierung:** Globale/lokale Hooks, sofern das genutzte Harness sie trägt.
  3. **Skills & Playbooks:** Gezielte Diffs in `rafistack` (inkl. Eintrag `modified: true` in `sources.json`).
  4. **Prosa-Regeln:** Nur als letzter Ausweg und extrem knapp.
* **Freigabe:** Liefert nach Zielort getrennte Vorschläge (Repo vs. Harness vs. `rafistack`) zur gezielten Auswahl.

---

## 8. Bekannte Stolpersteine & offene Prüf-Punkte

Die folgenden Punkte werden bewusst **vor bzw. während Schritt 3 und 4** durch echte Tests geklärt, statt theoretisch geraten zu werden:

| Thema | Aktueller Stand / Risiko | Wann & wie prüfen |
| --- | --- | --- |
| **Port-Abweichungen (`tools/forks.json`)** | 50 dokumentierte Abweichungen im Port (ca. 27 reine Skript-Technik); `autopilot-full` stoppt bei Stufe A. | Vor Commit 1/3 sichten; Stufe B in `tools/queue` statt tiefem Fork in `worker.md` lösen. |
| **`worker.md`-Verhalten** | Subagents lesen `worker.md` zuerst; Abweichungen wirken nur wörtlich im Auftrag. Verbietet Rückfragen, verlangt `ready`-PRs. | Beim Entwurf der Queue-Prompts in Schritt 6 explizit berücksichtigen. |
| **T3-Code-Worktrees vs. `pstack`-Worktrees** | T3 Code isoliert Threads; `pstack` legt eigene Worktrees an. Zusammenspiel ungetestet. | Direkt im ersten Probelauf in Antigravity (Schritt 4) testen und Guard-Regel ableiten. |
| **`grill-me` → `grilling`** | Ungeprüft, ob `grill-me` in Commit `1f8d61c` wirklich `grilling` nachlädt. | Direkt nach Commit 2 in `grill-me/SKILL.md` prüfen; ungenutztes `grilling` ggf. entfernen. |
| **Kontextlast bei 80 flachen Skills** | Zu viele `model-invoked` Skills könnten Routing-Qualität oder Token-Budget in Antigravity belasten. | In Schritt 3/4 prüfen, welche Skills automatisch im Kontext landen; `retro` vorerst manuell halten. |
| **Hooks & Headless-Start je Harness** | Hook-Fähigkeiten von Antigravity und Codex sowie der programmatische Start von `poteto-mode` durch `tools/queue` sind noch offen. | In Schritt 4/5 für Antigravity zuerst klären, anschließend für Claude Code und Codex dokumentieren. |
| **Text-Audit (Potetos Post)** | Kann die Skill-Liste spürbar verkürzen. | Bewusst **nach Schritt 4**, damit jede Kürzung ein sauberer Git-Diff auf den Originalen ist. |

---

## 9. Umsetzungsplan

1. **Commit 1 — Port-Basis:** Repo `rafistack` anlegen; `pstack-claude` (`0f3d74b`) unverändert nach `plugins/rafistack/` und `tools/` übernehmen, inklusive aller MIT-Lizenz- und Hinweisdateien.
2. **Commit 2 — Matt-Skills & Herkunft:** Die 9 Matt-Skills (`1f8d61c`) unverändert flach in `plugins/rafistack/skills/` ablegen, `LICENSE-MATT-POCOCK` und `sources.json` anlegen; dabei prüfen, ob `grill-me` tatsächlich `grilling` referenziert.
3. **Build-Check:** Build- und Verpackungs-Werkzeuge des Ports auf `rafistack` und 80 Skills anpassen/prüfen (inkl. Prüfung, wie viele Skills `model-invoked` sind).
4. **Erster Echtlauf in Antigravity:** Plugin in Antigravity installieren und eine reale Aufgabe mit `poteto-mode` unter T3 Code durchlaufen lassen. Worktree-Verhalten, Hook-Möglichkeiten und CLI-Start dokumentieren.
5. **Verdrahtung & Text-Audit:** Verweise in `to-spec` und `to-tickets` von `/setup-matt-pocock-skills` auf `/setup` umbiegen (`modified: true` in `sources.json`). Optional hier das Text-Audit auf Basis der echten Lauferfahrung als eigene Commits durchführen.
6. **Eigene Skills bauen (strikt nacheinander):**
   1. `setup` implementieren und an einem echten Ziel-Repo verifizieren.
   2. `tools/queue` + `/queue` implementieren (Linear-Frontier, max. 5 parallel, Stufe B seriell, `needs-human`).
   3. `debrief` implementieren und die bisherigen Einzel-Skills (`retro`, `reflect`, `correct`) gezielt ablösen oder verschlanken.

---

## 10. Akzeptanzkriterien

### Phase 1: Basis-Repo & Probelauf (Schritte 1–4)

* [x] Commit 1 und Commit 2 enthalten unveränderte Upstream-Dateien; alle MIT-Lizenzen und Copyright-Hinweise sind vollständig vorhanden.
* [x] `sources.json` listet jeden übernommenen Skill mit Quelle, exaktem Commit-Hash und `modified`-Status.
* [x] Die Build-Skripte erzeugen fehlerfreie Plugin-Artefakte unter dem Namen `rafistack` ohne Pfad- oder Namenskollisionen.
* [x] Mindestens eine echte Aufgabe wurde in Antigravity unter T3 Code mit `poteto-mode` erfolgreich abgeschlossen; das Worktree-Verhalten ist dokumentiert.

### Phase 2: Eigene Skills & Autonomie (Schritte 5–6)

* [x] `grill-me` → `to-spec` → `to-tickets` läuft durchgängig in einer Session und referenziert ausschließlich `rafistack` (`/setup`), keine alten Matt-Setup-Befehle.
* [x] `/setup` erzeugt eine valide `.agents/toolkit.json`, respektiert lokale Overrides (`.agents/toolkit.local.json`, `~/.config/rafistack/config.json`) und ist idempotent.
* [x] `tools/queue` + `/queue` respektieren strikt 1 Spec gleichzeitig, max. 5 parallele Tickets, 1 Issue = 1 PR, führen Worker isoliert auf Stufe A aus, mergen seriell nach Stufe B und setzen bei Fehlschlag zuverlässig `needs-human`.
* [x] `/debrief` trennt Vorschläge sauber nach Repo-Checks, Hooks und Skill-Änderungen und erzeugt ausschließlich evidenzbasierte Empfehlungen.
* [x] Alle Skill-Texte und Repo-Dokumentationen sind durchgängig auf Englisch verfasst; das Plugin lässt sich für Antigravity, Claude Code und Codex getrennt installieren.
