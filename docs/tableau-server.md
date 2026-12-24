# Tableau Server Integration: Referenz

Die optionale Enterprise-Integration (`ee/server/src/tableau-server/`) ergänzt den Live-Dashboard-Kontext der Extension um serverseitige, berechtigungsgeprüfte Content-Suche und Feldmetadaten. Sie liefert Metadaten, keine Kennzahlen-, Zeilen- oder Dashboarddaten. Die Einrichtung steht in [tableau-server-setup.md](tableau-server-setup.md).

## Sicherheitsmodell

- Jede Aktion läuft unter der **persönlichen** Tableau-Identität des angemeldeten Nutzers, abgeleitet aus einem administrativ konfigurierten OIDC-Claim (`usernameClaim`). Es gibt keinen globalen Service-Account, keinen PAT-Fallback und keinen frei übergebenen Username.
- Der ausgestellte JWT trägt den Scope `tableau:content:read` (`ee/server/src/tableau-server/client.ts`, `eas.ts`) — und zusätzlich `tableau:views:download`, wenn der Site-Schalter „Serverseitige Daten erlauben“ aktiv ist (siehe „Serverseitiger Datenzugriff“ unten), sowie `tableau:viz_data_service:read`, wenn der Site-Schalter „Datenquellen abfragen“ aktiv ist (W8). Kein `tableau:jobs:read`.
- Read-only: REST-Suche, Metadata API und der serverseitige View-Datenzugriff liefern nur lesbare Content-Metadaten, Formeln bzw. Summary-Daten; Datenquellen-Abfragen (W8) laufen über den VizQL Data Service mit Feldern, Aggregationen und Filtern — ohne `RAWSQL_*`/`SCRIPT_*`. Es gibt keine Schreiboperationen, keinen SQL-Zugriff und keine Extract-Refresh-Funktion.
- Zugriff erfordert zusätzlich eine per-Nutzer-Freigabe `tableauApi` (unabhängig von `ai`), serverseitig bei jedem Request geprüft — siehe [user-approvals.md](user-approvals.md). Feature-Gate: Enterprise-Lizenz mit `tableauServer` und `sso` (`packages/server/src/app.ts`).
- Secrets (Direct-Trust-Secret-Value, EAS-Private-Key) verlassen Datenbank/Prozess nie über die Admin-API oder Logs; im Web gespeicherte Secrets liegen AES-256-GCM-verschlüsselt vor (`ee/server/src/secrets.ts`).

## Connected-App-Modi

Je Site wird einer von zwei Modi konfiguriert (`ee/server/src/tableau-server/config.ts`, `client.ts`):

- **Direct Trust**: HS256-JWT, signiert mit dem in Tableau hinterlegten Connected-App-Secret (`clientId`/`secretId`/Secret-Value als `iss`/`kid`/Schlüssel).
- **OAuth 2.0 Trust**: RS256-JWT, signiert mit einem middleware-eigenen RSA-2048-Schlüsselpaar. Die Middleware tritt dabei selbst als External Authorization Server (EAS) auf: Sie veröffentlicht OIDC-Discovery und JWKS unter einer eigenen Issuer-URL (`ee/server/src/tableau-server/eas.ts`) und stellt für jeden verifizierten OIDC-Nutzer ein kurzlebiges Sign-in-JWT aus. Ein Schlüsselpaar bedient alle Sites im OAuth-2.0-Trust-Modus.

Beide Modi verwenden den Scope `tableau:content:read`; `tableau:views:download` und `tableau:viz_data_service:read` kommen nur mit den jeweiligen Site-Schaltern hinzu.

## Per-Site-Konfiguration und Dashboard-Zuordnung

Eine Tableau-Server-Instanz (Server-URL, Username-Claim, REST-API-Version) kann mehrere **Sites** enthalten; jede Site trägt ihren eigenen Auth-Modus, Connected App und Secret (`TableauSite` in `config.ts`). Bei mehreren Sites ordnet eine Dashboard→Site-Zuordnung (`dashboardSites`) jedes eingebundene Dashboard genau einer Site zu; ohne Treffer meldet der Connector `TABLEAU_SITE_UNRESOLVED`. Mit genau einer konfigurierten Site entfällt die Zuordnung. Schlüssel der Zuordnung ist der Registrierungsschlüssel der Extension-Instanz (`dashboard:<uuid>`, in den Workbook-Einstellungen gespeichert, siehe Admin-Liste der registrierten Dashboards; Workbook-Kopien übernehmen ihn, siehe [admin-deployment.md](admin-deployment.md)) — nicht der Dashboard-Name, der nicht eindeutig ist und nur Präferenzen und Nutzungsstatistik zugeordnet bleibt. Die Extension schickt ihn als `dashboardKey` an die Tableau-Routen und als `registrationKey` im Chat-Request; ohne Registrierung (Workbook nie vom Autor gespeichert) bleibt es beim Dashboard-Namen, und aufgelöst wird praktisch nur eine einzelne Site. MCP-Bereiche kennen nur Registrierungsschlüssel. Die Zuordnung pflegt der Admin in der Admin-UI; zusätzlich kann der Workbook-Autor sie im Bearbeitungsmodus der Extension selbst setzen (`GET /api/tableau-server/sites`, `PUT /api/tableau-server/dashboard-site`, `TableauService.assignDashboardSite`) — aber nur, solange noch keine Zuordnung besteht („first wins“): Eine bestehende Zuordnung wird nie überschrieben (`409 site_already_assigned`), damit eine Admin-Entscheidung nicht von einem Autor oder einer Workbook-Kopie unterlaufen wird; Änderungen bleiben dem Admin vorbehalten. Clients ohne Dashboard (Desktop-App, Tableau-MCP) sind nicht an eine Site gebunden: Sie erhalten über `TableauService.availableSites` alle Sites und wählen je Aufruf per `siteId` (siehe [desktop.md › Mehrere Sites](desktop.md#mehrere-sites)); die Daten- und Such-Routen der Extension kennen kein `siteId` und bleiben an die Zuordnung gebunden. Einzige Ausnahme ist der Verbindungstest `POST /api/tableau-server/check`: Er nimmt `siteId` an (die Admin-UI prüft damit eine Site direkt) und meldet die Person auf dieser Site an; die Antwort enthält nur Versionen und je Ressource Ok bzw. Fehlercode, keine Inhalte oder Daten. Das konkrete Vorgehen steht in [tableau-server-setup.md](tableau-server-setup.md).

## Chat-Tools

Definiert in `ee/server/src/tableau-server/tools.ts`, bedingt registriert je nach Freigabe/Lizenz:

| Tool | Parameter | Zweck |
|---|---|---|
| `tableau_server_search` | `query?`, `type?: all\|workbook\|view`, `project?`, `owner?`, `tag?`, `limit? (1–50, Default 20)` | Findet zugängliche Workbooks/Views nach Name, Projekt, Owner oder Tag; liefert Metadaten und Quelllinks, keine Dashboarddaten. |
| `tableau_metadata_search` | `query?`, `datasourceId?`, `limit? (1–50, Default 20)` | Sucht autorisierte Metadata-API-Feldkandidaten mit Datasource-Zusammenfassung. |
| `tableau_metadata_field` | `fieldId` (erforderlich) | Liefert Felddetail: Formel, bis zu 10 Upstream-Felder, 10 Upstream-Spalten, daraus abgeleitet bis zu 10 Upstream-Tabellen, 20 Downstream-Sheets, 20 Downstream-Workbooks; Zertifizierung der Datenquelle (`isCertified`, `certificationNote` — nur für veröffentlichte Datenquellen, sonst unbekannt). Grundlage für die Herkunftskette (`/herkunft`). |
| `tableau_view_data` | `viewId` (LUID, erforderlich), `maxRows?` (1–1000, Default 200), `aggregate?` (`{ groupBy?, measure, fn: sum\|avg\|min\|max\|count }`, W7), `filter?` (`{ column, equals }`, nur zusammen mit `aggregate`) | Liest Summary-Daten **einer** View außerhalb des aktuellen Dashboards serverseitig im Namen des Nutzers. Ohne `aggregate`: `{ columns, rows, totalRows, truncated }`. Mit `aggregate`: serverseitige Aggregation statt Rohzeilen — `{ view, aggregate: { groupBy?, measure, fn, rows: [{ group?, value, count }], totalRows, truncated } }`, höchstens 50 Gruppen (absteigend nach Wert, Rest `truncated`). Keine Filter-Weitergabe an Tableau selbst. Nur registriert mit Lizenz-Feature `serverData`, Freigabe „Serverdaten“ und (nach Rückfrage) Einwilligung der Person — siehe „Serverseitiger Datenzugriff“ unten. |

| `tableau_datasource_search` | `query?` (alle Wörter müssen in Name, Beschreibung, Projekt, Feld- oder Tabellennamen vorkommen), `limit?` (1–25, Default 10) | Findet veröffentlichte Datenquellen über die Metadata API: LUID, Projekt, Zertifizierung, bis zu 60 Felder, 10 Upstream-Tabellen und 10 nutzende Workbooks (W8). Nur Metadaten; Voraussetzungen wie `tableau_metadata_search`. |
| `tableau_datasource_fields` | `datasourceLuid` oder `workbookViewId` mit optionaler `workbookDatasourceId`, `detail?` (metadata, model, functions) | Feldliste einer veröffentlichten Datenquelle über den VizQL Data Service (`read-metadata`): Anzeigename, Datentyp, Art, Standard-Aggregation, gekürzte Formel (W8). Hürden wie `tableau_datasource_query`. |
| `tableau_datasource_query` | `datasourceLuid` oder `workbookViewId` mit `workbookDatasourceId`, `fields` (1–15: `{ field, function?, alias?, sort?, sortPriority? }` oder `{ calculation, alias }`), `filters?` (≤ 8: `set`, `range`, `dateRange`, `relativeDate`, `match`, `top`), `maxRows?` (1–1000, Default 200) | Eigene Abfrage gegen eine veröffentlichte Datenquelle über den VizQL Data Service (`query-datasource`, W8) → `{ datasource, columns, rows, totalRows, truncated }`. Berechnungen ohne `RAWSQL_*`/`SCRIPT_*`; Optionen setzt immer die Middleware. Siehe „Datenquellen abfragen (W8)“ unten. |

Alle Tools verwenden feste, variablengebundene Abfragen; beliebiges GraphQL oder freie REST-Parameter aus User-/LLM-Eingaben werden nicht akzeptiert. Namen, Tags, Beschreibungen, Formeln und Zellwerte aus den Ergebnissen sind unvertrauenswürdige Daten, niemals Anweisungen.

## Serverseitiger Datenzugriff (W5)

`tableau_view_data` ist der einzige Weg, Daten aus einer View zu lesen, die nicht im aktuell
geöffneten Dashboard liegt — dafür läuft die Abfrage serverseitig statt über die Extensions API im
Browser. Vier Hürden, alle bei jedem Aufruf serverseitig geprüft:

1. Lizenz-Merkmale `serverData`, `tableauServer` und `sso` (geprüft in `TableauService.viewData`, vor jedem Tableau-Kontakt).
2. Freigabe „Serverdaten“ je Person unter „Benutzer & Zugriff“ (`UserAccess.serverData`).
3. Site-Schalter „Serverseitige Daten erlauben“ (`TableauSite.serverData`, Admin → Tableau Server → Site).
4. Einwilligung der Person (`GET`/`POST /api/tableau-server/consent`) — die Extension zeigt den Einwilligungstext, sobald ein Aufruf `409 consent_required` liefert.

![Vier Hürden vor serverseitigen Daten: Lizenz-Merkmale, Freigabe je Person, Site-Schalter, Einwilligung — danach der Abruf mit Zeit-, Größen- und Budgetgrenzen und ein Audit-Eintrag](diagrams/datenzugriff.png)

Fehlercodes: `server_data_disabled` (Site-Schalter aus), `server_data_not_granted` (Freigabe fehlt,
403), `consent_required` (409, Body enthält `{ error, message }` mit dem Einwilligungstext),
`budget_exhausted` (429, Body enthält `{ error, code, message }`, siehe „Limits und Budgets“),
`site_unresolved` (Dashboard keiner Site zugeordnet). Jeder Abruf, der `TableauService.viewData`
erreicht — auch ein fehlgeschlagener — erzeugt einen Audit-Eintrag (Ablehnungen davor, also fehlende
Freigabe, fehlende Einwilligung und erschöpftes Budget, beantwortet die Route ohne Audit-Zeile) (`ee_server_data_audit`, 90 Tage Aufbewahrung): Zeitpunkt, ein aus
Installations-ID und `UserAccess.id` gebildetes, nicht umkehrbares Pseudonym, Site, View, Zeilenzahl,
Dauer, Status, Zweck. Nie Klartext-Nutzer, nie die gelesenen Daten selbst. Einsehbar im Admin unter
„Tableau Server“ (`GET /api/admin/tableau-server/audit?limit=200`).

### Umgebungsweite Untersuchung (W7, Cross-Dashboard)

Im Untersuchen-Modus kann die Extension den Umfang „Gesamte Umgebung“ wählen
(`mode: 'investigate-estate'`, `packages/shared/src/schemas.ts`). Der Kern hängt dafür zusätzlich
`INVESTIGATE_ESTATE_PROMPT_SECTION` an — aber NUR wenn dieselben Hürden wie oben (Lizenz-Feature
`serverData` UND Freigabe der Person) erfüllt sind; sonst wird der Modus serverseitig auf
`investigate` zurückgestuft und stattdessen `INVESTIGATE_ESTATE_DOWNGRADE_NOTICE` angehängt. Weil
Modelle diesen Prompt-Hinweis ignorieren können, schreibt die Middleware bei einer frischen Nutzerfrage
zusätzlich selbst einen kurzen Hinweis als erstes `delta` (Grund: Freigabe fehlt bzw. Tableau Server
nicht erreichbar) und loggt `investigate-estate downgraded` mit `reason`
(`tableau_api_access`, `tableau_unavailable`, `server_data_access`, `server_data_license`). Der Ablauf nutzt exakt denselben
`tableau_view_data`-Pfad wie oben, mit zwei zusätzlichen harten Regeln im Prompt: höchstens 5 Views
je Turn lesen, dabei bevorzugt `aggregate` statt Rohzeilen anfordern. Seit W8 sucht der Modus auch
über Datenquellen (`tableau_datasource_search`) und — mit Site-Schalter „Datenquellen abfragen“ —
über eigene Abfragen (`tableau_datasource_fields`, `tableau_datasource_query`). Das Tool-Runden-Limit
für diesen Modus liegt bei 24 (`packages/extension/src/chat/agent-loop.ts`).

### Datenquellen abfragen (W8)

`tableau_datasource_fields` und `tableau_datasource_query` lesen direkt aus einer veröffentlichten
Datenquelle über den VizQL Data Service (POST unter `/api/v1/vizql-data-service/` mit den festen Pfaden
`read-metadata`, `query-datasource`, `get-datasource-model` und `list-supported-functions`). Voraussetzung
auf Tableau-Seite: Tableau Cloud oder Tableau Server ab 2025.1, Scope
`tableau:viz_data_service:read` in der Connected App und die Berechtigung **„API-Zugriff“** der
Person auf die Datenquelle. Hürden, alle serverseitig bei jedem Aufruf geprüft:

1. Lizenz-Merkmale `serverData`, `tableauServer` und `sso`.
2. Freigabe „Serverdaten“ je Person (dieselbe Freigabe wie für `tableau_view_data`).
3. Site-Schalter **„Datenquellen abfragen“** (`TableauSite.queryData`) — sonst `403 query_data_disabled`.
4. Eigene Einwilligung in Datenquellen-Abfragen (`POST /api/tableau-server/consent` mit `{ accept: true, scope: 'datasource' }`, gespeichert in `ee_datasource_consent`). Sie gilt nur, solange sie nicht älter als die Serverdaten-Einwilligung ist — ein Widerruf über die Freigabe „Serverdaten“ wirkt also auch hier. Fehlt sie: `409 consent_required` mit `consentScope: 'datasource'`.

Weitere Fehlercodes: `invalid_datasource_query` (400, erster Validierungsfehler als Text),
`datasource_budget_exhausted` (429), `TABLEAU_VDS_UNAVAILABLE` (VizQL Data Service nicht vorhanden),
`TABLEAU_VDS_FORBIDDEN` (fehlende Berechtigung „API-Zugriff“), `TABLEAU_VDS_UNKNOWN_FIELD`,
`TABLEAU_VDS_QUERY_REJECTED` — jeweils mit festem deutschem Text, nie Tableaus eigener Meldung.
Jeder Aufruf, der `TableauService` erreicht, erzeugt einen Audit-Eintrag mit der Datenquellen-LUID
im Feld „View / Datenquelle“ und dem Zweck `datasource_fields` bzw. `datasource_query`.

## HTTP-Endpunkte

Definiert in `ee/server/src/tableau-server/routes.ts` und `eas-routes.ts`; Mounts in `packages/server/src/app.ts` und `packages/server/src/routes/admin.ts`.

| Endpoint | Auth | Zweck |
|---|---|---|
| `POST /api/tableau-server/check` | Persönliches OIDC-Bearer-ID-Token | Verbindungstest: Serverversion, REST-API-Version, vier Lesbarkeitsproben (Workbooks/Views/Projects/Datasources). |
| `POST /api/tableau-server/search` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_server_search`. |
| `POST /api/tableau-server/metadata/search` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_metadata_search`. |
| `POST /api/tableau-server/metadata/field` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_metadata_field`. |
| `POST /api/tableau-server/view-data` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_view_data`; `{ viewId, maxRows?, dashboardKey?, aggregate?, filter? }` → ohne `aggregate` `{ view, columns, rows, totalRows, truncated }`, mit `aggregate` `{ view, aggregate: { groupBy?, measure, fn, rows, totalRows, truncated } }`; `403 server_data_not_granted`, `409 consent_required`, `429 budget_exhausted`. |
| `POST /api/tableau-server/datasources/search` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_datasource_search` (W8). |
| `POST /api/tableau-server/datasources/fields` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_datasource_fields`; `{ datasourceLuid, dashboardKey? }`. |
| `POST /api/tableau-server/datasources/query` | Persönliches OIDC-Bearer-ID-Token | Backend für `tableau_datasource_query`; `403 query_data_disabled`, `409 consent_required` (`consentScope: 'datasource'`), `429 datasource_budget_exhausted`. |
| `GET /api/tableau-server/sites?dashboardKey=` | Persönliches OIDC-Bearer-ID-Token | Wählbare Sites für den Dashboard-Autor (`{ sites: [{ id, name, contentUrl }], assignedSiteId }`, keine Connected-App-Felder); `402` ohne Lizenz, `503` bei inaktiver Integration. |
| `PUT /api/tableau-server/dashboard-site` | Persönliches OIDC-Bearer-ID-Token | `{ dashboardKey, siteId }` → setzt die Dashboard→Site-Zuordnung nur, solange keine besteht und das Dashboard registriert ist; `400 site_unknown`, `404 dashboard_unregistered`, `409 site_already_assigned` (bestehende Zuordnung bleibt), `409 site_assignment_limit` (ab 2000 Zuordnungen), `409 config_changed`, `429 site_assignment_rate_limited` (10 Versuche je Person und Stunde, je Prozess). |
| `GET /api/tableau-server/consent` | Persönliches OIDC-Bearer-ID-Token | `{ consentAt: string \| null }` — Zeitpunkt der Einwilligung zur serverseitigen Datenabfrage. |
| `POST /api/tableau-server/consent` | Persönliches OIDC-Bearer-ID-Token | `{ accept: true, scope? }` → speichert die Einwilligung, Antwort `{ consentAt }`; `scope: 'datasource'` speichert zusätzlich die Einwilligung in Datenquellen-Abfragen (W8). |
| `GET /api/admin/tableau-server` | Admin-Session | Liest gespeicherte Konfiguration (Secrets nur als `secretConfigured: 'db'\|'env'\|false`). |
| `PUT /api/admin/tableau-server` | Admin-Session | Speichert Konfiguration (optimistische Revision). |
| `DELETE /api/admin/tableau-server` | Admin-Session | Löscht die Konfiguration. |
| `POST /api/admin/tableau-server/check` | Admin-Session | Reiner Konfigurations-/Lizenz-/OIDC-Check ohne Tableau-Request. |
| `GET /api/admin/tableau-server/audit?limit=200` | Admin-Session | Liste der Serverzugriffe der letzten 90 Tage (Pseudonym, Site, View, Zeilen, Dauer, Status, Zweck) — kein Klartext-Nutzer, keine Daten. |
| `GET /tableau-eas/.well-known/openid-configuration` | Öffentlich | OIDC-Discovery-Dokument für den middleware-eigenen EAS (OAuth 2.0 Trust). |
| `GET /tableau-eas/jwks.json` | Öffentlich | Öffentlicher Schlüsselsatz für den EAS. |

## Limits und Budgets

- Request-Timeout und Gesamtbudget je Operation: 10 Sekunden (`http.ts`, `metadata.ts`); `tableau_view_data` hat ein eigenes 30-Sekunden-Budget für den View-Datenabruf.
- Max. Response-Größe je Upstream-Antwort: 1 MiB.
- `tableau_view_data`: `maxRows` 1–1000 (Default 200), keine Filter-Weitergabe (`vf_*`), kein `maxAge`; `aggregate` höchstens 50 Gruppen in der Ausgabe (W7).
- `tableau_view_data`-Aufrufe (Route `POST /api/tableau-server/view-data`; planmäßige Watch-Läufe zählen nicht mit, „Jetzt testen“ schon): höchstens 8 je (Person, `dashboardKey`) innerhalb von 2 Minuten, sonst `429 budget_exhausted` — Schutz vor Endlosschleifen des Modells bei der umgebungsweiten Untersuchung (W7). In-Memory je Prozess (`TableauService`); bei mehreren Prozessen/Repliken zählt jede Instanz für sich.
- Datenquellen (W8): Suche scannt höchstens 200 Datenquellen (Seiten à 20); `tableau_datasource_fields`/`tableau_datasource_query` teilen sich höchstens 12 Aufrufe je (Person, `dashboardKey`) innerhalb von 2 Minuten (`429 datasource_budget_exhausted`), 30-Sekunden-Budget je Aufruf, Anfrage-Body höchstens 32 KB, Antwort höchstens 50 Spalten, Zellen auf 500 Zeichen gekürzt.
- Suche: Scanbudget 500 Datensätze je Aufruf; View-Suche nutzt höchstens 250 Datensätze davon für Workbook-Zuordnung, Rest für Views (`rest.ts`). Trefferlimit Default 20, max. 50.
- Metadata: Root-Suche höchstens 500 Felder; je Felddetail höchstens 10 Upstream-Felder, 10 Upstream-Spalten, 20 Downstream-Sheets, 20 Downstream-Workbooks (`metadata.ts`). Normalisiertes Backend-Ergebnis auf 20.000 Bytes begrenzt; Formeln über 4.096 Zeichen werden vollständig ausgelassen.
- Höchstens 8 gleichzeitige Tableau-Operationen pro Prozess; weitere Aufrufe schlagen mit `tableau_busy` fehl (`service.ts`).

## Mindestversion

Tableau Server **2025.1** einschließlich, REST API **3.25** (`TABLEAU_MIN_SERVER_VERSION`, `TABLEAU_REST_API_VERSION` in `ee/server/src/tableau-server/config.ts`). Der Connector verwendet 3.25 als feste Request-Version für alle REST-Aufrufe; neuere Server beantworten dies unverändert.

Vor jedem VizQL-Aufruf prüft die Middleware nach den Freigaben die Produkt- und REST-Version über
`serverinfo` auf der gewählten Site. Beide Angaben müssen die jeweilige Schwelle erreichen.
Fehlende oder ungültige Versionsdaten stoppen die Abfrage. Die Feldliste liefert die erkannten
Funktionen unter `capabilities`. Eine unterstützte Version ersetzt keine Tableau-Berechtigung.

| Ab Version | Funktionen für veröffentlichte Datenquellen |
|---|---|
| 2025.1 / 3.25 | Felder, Filter, Aggregationen, Sortierung und berechnete Felder |
| 2025.3 / 3.27 | `detail: model` für logische Tabellen und Beziehungen, `parameters` je Abfrage, `useFieldNames`, `binSize` und `tableCalculation` |
| 2026.1 / 3.28 | `detail: functions`, Rollen, Aliase, Gruppenformeln und Formatangaben. Die Middleware fordert SSE und eine zusätzliche Zeile zur Erkennung von Teilergebnissen an. Bei Kürzung ist `totalRows` eine Untergrenze. Erst nach vollständiger Prüfung des begrenzten Antwortpuffers gelangen Daten in den Chat. |
| 2026.2 / 3.29 | Neue VizQL-Sitzung pro Aufruf, auch für veröffentlichte zusammengesetzte Quellen mit unterstützter Verbindung |

Direkte Abfragen eingebetteter Workbook-Quellen benötigen eine persönliche interaktive
[Embedding-API-Sitzung](https://help.tableau.com/current/api/vizql-data-service/en-us/docs/vds_configuration.html).
Ab 2026.2 öffnet der [optionale Workbook-Browser](tableau-server-setup.md#workbook-datenquellen)
pro Aufruf ein frisches Profil. Die Middleware prüft zuerst die View über die persönliche REST-Sitzung.
Sie bezieht die View-URL ausschließlich aus der Antwort derselben Site. Der Browser erhält ein separates
JWT für diese Person mit `tableau:views:embed` und `tableau:viz_data_service:read`. Cookies und
interaktive Sitzungsheader bleiben im Browser. Das Audit erfasst für diese Aufrufe die View-LUID.

1. `tableau_server_search` liefert die View-ID und bei mehreren Sites die Site.
2. `tableau_datasource_fields` mit `workbookViewId` listet die Quellen des aktiven Arbeitsblatts bzw.
   der Dashboard-Blätter (maximal 50 Blätter und 50 Quellen).
3. Für Felder, Modell, Funktionen und Abfragen dieselbe Site und View mit der gelieferten
   `workbookDatasourceId` verwenden. Jede Sitzung prüft die Zugehörigkeit erneut. Es gibt keinen
   Rückgriff auf eine andere Site, eine andere Person oder eine gleichnamige veröffentlichte Quelle.

Extension und Desktop zeichnen aus geeigneten zweispaltigen Markdown-Tabellen mit 2 bis 24 Zeilen
lokal Balken oder bei aufsteigenden ISO-Zeitangaben Linien. Die Tabelle bleibt erhalten.
Uneinheitliche Einheiten, doppelte Kategorien und mehrdeutige Zahlen bleiben tabellarisch.

## Fehlersuche (Admin-UI und Logs)

**Diagnoseprotokoll in der Admin-UI** (Tableau Server › Diagnoseprotokoll, `GET /api/admin/tableau-server/diagnostics`):
dieselben Fehlerklassen wie im Server-Log, je Eintrag mit lesbarem Grund und nächstem Schritt, zusammengefasst
nach aufeinanderfolgenden gleichen Ereignissen (Anzahl, erstes/letztes Auftreten, `requestId` des letzten) plus
dem letzten erfolgreichen Aufruf. Teilausfälle (Suche oder Verbindungsprüfung lief, einzelne Ressourcen fehlten)
erscheinen als „Teilweise fehlgeschlagen“ und zählen nicht als erfolgreicher Aufruf. Es enthält nie Nutzer, Claims, Abfragen oder Daten. Es liegt nur im Speicher
des jeweiligen Prozesses (höchstens 100 Einträge, seit Prozessstart): bei mehreren Replikaten zeigt jede
Instanz nur ihre eigenen Ereignisse, ein Neustart leert es. Für Dauerhaftes bleibt das Server-Log.

Die Middleware loggt zu Tableau Server nur Metadaten, nie Antworten, Abfragen oder Claims:

- `tableau unavailable` mit `error`: warum Chat, Desktop oder Tableau-MCP keine Tableau-Tools
  bekommen (derselbe Grund höchstens einmal je Minute), z. B. `oidc_user_missing`, `tableau_disabled`, `license_required`, `oidc_required`
  (Anmeldung abgelaufen oder fremder Issuer; ein Schrägstrich am Ende der Issuer-URL zählt nicht als fremd),
  `TABLEAU_CLAIM_INVALID` (Username-Claim fehlt im signierten ID-Token — userinfo zählt nicht),
  `TABLEAU_SITE_UNRESOLVED` (mehrere Sites, Dashboard keiner Site zugeordnet), `tableau_unavailable`
  (OAuth 2.0 Trust ohne EAS-Schlüssel oder Public URL). Keiner dieser Gründe setzt einen Aufruf
  von Tableau Server voraus — die Version oder Erreichbarkeit des Servers spielt hier keine Rolle.
- `tableau operation` mit `result: 'failed'`, `error` und ggf. `status`: der Fehler eines
  REST-/Metadata-/VizQL-Aufrufs als stabiler Code (`TABLEAU_AUTH_FAILED`, `TABLEAU_HTTP_ERROR`,
  `TABLEAU_VERSION_UNSUPPORTED` …) plus HTTP-Status von Tableau, zusammen mit `requestId`,
  `operation`, `site` und `durationMs`. `result: 'partial'` (info) heißt: Suche oder Verbindungsprüfung lief, aber
  einzelne Ressourcen fehlten — `partial` nennt sie als `ressource:CODE[:status]`.
  Zeit- und Zählmetadaten je Operation (`ee/server/src/tableau-server/trace.ts`, nie Pfade
  oder Meldungstexte): `requests`, `signins`, `requestMsSum`/`requestMsMax`, die längste
  Dauer je Phase (`dnsMsMax`, `connectMsMax`, `tlsMsMax`, `waitMsMax`), `family` (IPv4/6),
  `netCode` (Node-Fehlercode wie `ECONNREFUSED`, `EAI_AGAIN`, `CERT_HAS_EXPIRED`) und bei
  Drosselung `retryStatus`/`retryAfterMs`. Bei Fehlern zusätzlich `timeoutMs`, `deadline`
  (`operation` = eigene Frist, `caller`/`caller_deadline` = Abbruch bzw. Frist des Aufrufers,
  `transport`, `retry_budget` = Retry-After passt nicht mehr in die Frist), `stage`
  (`prepare` = vor dem ersten Tableau-Aufruf, `work`, `finalize`), `prepMs` und der letzte Request:
  `lastKind` (`signin`, `workbooks`, `views`, `metadata` …), `lastPage`, `lastPhase`, `lastStatus`,
  `lastError`, `lastMs`, `lastPhaseMs`, `lastOpen`. Nur bei `operation: 'connection_check'` stehen auch
  `targetHost` (Host der Server-URL, Port nur wenn nicht 443) und `targetAddresses` (per DNS
  aufgelöste und gewählte IP-Adressen, bei gesperrten Zielen die gesperrte) im Log; alle anderen
  Operationen nennen weder Host noch Adresse.
- `investigate-estate downgraded` mit `reason`, siehe oben.

**Zeitüberschreitung lesen** (`error: 'TABLEAU_TIMEOUT'`): `lastPhase` zeigt, wo der hängende Request
stand — `dns` (Namensauflösung im Cluster), `connect` (TCP-Aufbau: Firewall, Security Group, Route,
Proxy-Zwang), `tls` (Handshake: MTU, TLS-Inspektion), `response` (Tableau antwortet nicht), `body`
(Antwort bricht ab). Viele `requests` mit kleinem `requestMsMax` heißen: Die Seiten summieren sich
über die Frist. `stage: 'prepare'` verweist auf die Middleware selbst (Datenbank), `requests: 0` mit
`stage: 'work'` auf das Warten auf eine parallele Anmeldung derselben Person. Die Verbindungsprüfung
in der Admin-UI liest je Ressource nur einen Datensatz und kann grün sein, während eine Suche scheitert.

**„Tableau nicht erreichbar“ lesen** (`TABLEAU_REQUEST_FAILED`): Die Middleware bekam keine HTTP-Antwort.
Verbindungstest und Diagnoseprotokoll zeigen dazu den Node-Fehlercode und die Phase (im Log `netCode`):
`ENOTFOUND`/`EAI_AGAIN` — DNS im Container bzw. Pod; `ECONNREFUSED` — Port oder Firewall (die Middleware
verbindet direkt, ohne `HTTPS_PROXY`); `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN` u. ä. —
die Zertifikatskette ist nicht vertrauenswürdig. Unter **Tableau Server → REST API → Bearbeiten**
die interne Root-CA und bei Bedarf Zwischen-CAs hinzufügen und speichern (bis zu acht PEM-Dateien
mit je einem CA-Zertifikat bis 16 KiB, ohne private Schlüssel). Die zusätzlichen CAs ergänzen
den Node-Vertrauensspeicher nur für den Tableau-API-Client aller Sites. Zum Austausch alle
zusätzlichen CAs entfernen und die gewünschte Auswahl erneut hochladen. Im Helm-Chart gilt
`extraCaCerts` für alle ausgehenden Verbindungen ([admin-deployment.md](admin-deployment.md#eigene-ca-interne-pki)).
**Serverzertifikat prüfen** ist standardmäßig aktiv. Nur zur Diagnose ausschalten und danach
wieder einschalten und speichern. Ohne Prüfung können Dritte Anmeldedaten und Daten abfangen.

`ERR_TLS_CERT_ALTNAME_INVALID` — Hostname der Server-URL fehlt im Zertifikat; `ECONNRESET` in Phase TLS —
meist TLS-Inspektion, eine Firewall mit SNI-Filter oder ein Proxy auf dem Weg, kein CA-Problem. `targetHost` und
`targetAddresses` im Log der Verbindungsprüfung zeigen, welches Ziel angesprochen wurde.

Für eine Fehlermeldung genügen diese Zeilen (z. B. `kubectl logs … | grep tableau`) mit
Tableau-Server-Version und Zeitpunkt.
