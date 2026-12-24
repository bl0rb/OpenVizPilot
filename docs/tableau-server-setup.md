# Tableau Server: Konfiguration und Betrieb

Diese Anleitung beschreibt die Einrichtung der Tableau-Server-Integration. Was die Integration tut, ihr Sicherheitsmodell, die Chat-Tools und die HTTP-Endpunkte stehen in [tableau-server.md](tableau-server.md). Sie setzt Tableau Server 2025.1 einschließlich und REST API 3.25 oder höher voraus.

## Voraussetzungen

- SQLite oder PostgreSQL für die Admin-Einstellungen.
- Enterprise-Lizenz mit `tableauServer` und `sso`.
- Funktionierende OIDC-Anmeldung. Der konfigurierte Claim muss exakt dem Tableau-Username entsprechen: `email`, `preferred_username`, `upn` oder ein benutzerdefinierter Claim.
- Der gewählte Claim muss vom IdP administrativ kontrolliert und für die Zielgruppe stabil gepflegt werden. OpenVizPilot verändert weder Domain noch Groß-/Kleinschreibung und verwendet keine Ersatzidentität.
- Je Tableau-**Site** eine eigene Tableau Connected App — entweder **Direct Trust** (Client-ID, Secret-ID,
  Secret-Wert) oder **OAuth 2.0 Trust** (Issuer-URL, JWKS; das Schlüsselpaar erzeugt die Middleware selbst und
  bedient alle Sites gemeinsam). Der JWT-Scope ist in beiden Fällen `tableau:content:read` — nur mit dem Site-Schalter
  „Serverseitige Daten erlauben“ (siehe unten) zusätzlich `tableau:views:download`.
- Für den serverseitigen Datenzugriff (`tableau_view_data`, W5) zusätzlich Enterprise-Lizenz mit `serverData`.
- Optional: `OVP_SECRET_KEY` (mindestens 32 Zeichen, z. B. `openssl rand -hex 32`), damit Direct-Trust-Secrets
  verschlüsselt im Web gespeichert werden können, statt nur per Umgebungsvariable. Ohne diesen Schlüssel sind die
  Secret-Felder in der Admin-UI deaktiviert und nur Env-Secret-Referenzen (`OVP_TABLEAU_...`) nutzbar.
- Bei OAuth 2.0 Trust muss die Middleware unter einer festen HTTPS-Public-URL erreichbar sein, und Tableau muss die
  daraus abgeleitete Issuer-URL (`<Issuer URL>/.well-known/openid-configuration`) sowie die JWKS-URL per HTTPS
  erreichen können (Firewall/Proxy entsprechend freigeben).
- Für Metadata API auf Tableau Server muss ein Server-Admin den Metadata-Service aktivieren: `tsm maintenance metadata-services enable`. Die Aktivierung erzeugt bzw. ersetzt den Metadata-Index und kann Dienste neu starten. Data Management/Catalog ist für den vollständigen externen Asset-Kontext relevant; ohne diese Lizenz gelten zusätzliche Sichtbarkeitsgrenzen.
- Erreichbarer Tableau-Server mit vertrauenswürdiger TLS-Kette. Die Server-URL muss eine HTTPS-Origin ohne Pfad, Query, Credentials oder Fragment sein.

## Einrichtung

Beide Trust-Arten setzen eine funktionierende Single-Sign-On-Anmeldung (OIDC) und eine Enterprise-Lizenz mit `sso`
und `tableauServer` voraus; der gewählte Username-Claim (global, gilt für alle Sites) muss dem Tableau-Benutzernamen
entsprechen (auf Tableau Cloud der E-Mail-Adresse). Server-URL und Username-Claim gelten für den gesamten Tableau
Server; jede **Site** darauf bekommt in `/admin` unter **Tableau Server → Sites** eine eigene Karte mit eigenem
Auth-Modus, eigener Connected App und eigenem Secret.

### Direct Trust (je Site)

1. Site-Karte anlegen (**+ Site hinzufügen**), Name und Content-URL eintragen (leer = Default-Site; Tableau Cloud
   verlangt immer einen Wert). Authentifizierung auf **Connected App – Direct Trust** stellen.
2. In Tableau: Settings → Connected Apps → New Connected App → Direct Trust. Name, Access level und Domain
   allowlist (Public URL der Middleware) setzen, Enable connected app aktivieren.
3. Client-ID und Secret-ID in die Site-Karte eintragen.
4. Unter **Secret-Ablage** wählen: Secret Value entweder in der Datenbank über **Ersetzen** speichern (verschlüsselt im Web, braucht
   `OVP_SECRET_KEY`) oder als Deployment-Umgebungsvariable mit `OVP_TABLEAU_`-Präfix bereitstellen, zum Beispiel
   `OVP_TABLEAU_CONNECTED_APP_SECRET` (Env-Referenz-Feld in der Site-Karte eintragen; in Kubernetes kann die
   Variable aus einem vorhandenen Secret kommen; nach einer Änderung alle Replicas neu starten). Der Secret-Wert
   wird nie über die Admin-API gelesen oder zurückgegeben — nur `secretConfigured: 'db' | 'env' | false`.
5. Server-URL (einmal, gilt für alle Sites) und Username-Claim (global) oben eintragen, Integration aktivieren,
   speichern.
6. **Eingaben prüfen** validiert je Site die gespeicherte Konfiguration, Lizenz, OIDC-Bereitschaft und
   Secret-Verfügbarkeit. Diese Aktion kontaktiert Tableau nicht.
7. Nach dem Speichern den Button **Verbindung testen** der jeweiligen Site-Karte verwenden. Der Button
   ist nur bei geladener, aktivierter und unveränderter Konfiguration sowie vorhandener Lizenz und
   OIDC-Bereitschaft aktiv; ist er gesperrt, steht der Grund daneben. Das Ergebnis erscheint in der Site-Karte;
   schlägt der Test fehl, nennt sie die Fehlerklasse mit festem Klartext und, falls bekannt, dem nächsten
   Schritt — nie Tableaus eigene Fehlertexte. Scheitern einzelne Prüfungen (Serverinfo, Workbooks, Views,
   Projekte, Datenquellen), steht die Klasse je Prüfung daneben (z. B. `TABLEAU_AUTH_FAILED`, mit HTTP-Status,
   falls vorhanden) und jeder nächste Schritt einmal darunter; `TABLEAU_AUTH_FAILED` mit 408, 429 oder 5xx
   gilt als vorübergehender Ausfall, nicht als Ablehnung. Scheitert der ganze Test, steht dort der Text der
   Middleware mit Code (z. B. `license_required`, `TABLEAU_TIMEOUT`).

### OAuth 2.0 Trust (je Site, ein gemeinsamer Schlüssel)

OpenVizPilot tritt dabei selbst als External Authorization Server (EAS) auf: Es besitzt ein eigenes RSA-2048-
Schlüsselpaar, veröffentlicht OIDC-Discovery und JWKS unter einer Issuer-URL und stellt für jeden verifizierten
OIDC-Nutzer ein kurzlebiges RS256-JWT aus. Dieses Schlüsselpaar ist **ein gemeinsames** für alle Sites im
OAuth-2.0-Trust-Modus (jede OAuth-Site-Karte zeigt dieselbe Issuer-URL) — es gibt kein aus Tableau
stammendes Shared Secret; der Schlüssel bleibt unter eigener Kontrolle. Der private Schlüssel verlässt Datenbank
und Prozess nie — weder über die Admin-API noch in Logs.

1. Für mindestens eine Site-Karte Authentifizierung auf **Connected App – OAuth 2.0 Trust** stellen und ohne
   weitere Angaben speichern — auch im deaktivierten Entwurf. Dabei erzeugt die Middleware einmalig den
   EAS-Schlüssel; die Site-Karte zeigt danach die schreibgeschützte **Issuer URL** mit Kopieren-Knopf, **JWKS-URL**
   und **Key-ID** unter „Technische Details“. Die passenden Schritte stehen jeweils direkt in der Karte.
2. Issuer URL über den Kopieren-Button der Site-Karte übernehmen.
3. In Tableau je Site: Settings → Connected Apps → New Connected App → OAuth 2.0 Trust. Name vergeben, Issuer URL
   einfügen, Enable connected app aktivieren. Tableau zeigt danach die **Site ID** (Site-LUID) an.
4. Site ID in die jeweilige Site-Karte eintragen, Server-URL (global) sowie Username-Claim (global) eintragen,
   Integration aktivieren, speichern.
5. **Eingaben prüfen** je Site ausführen (kontaktiert Tableau nicht).
6. **Verbindung testen** je Site ausführen.

Ändert sich die Public URL der Middleware, ändert sich auch die Issuer-URL — sie muss dann in Tableau je Site
nachgezogen werden. Vorausgesetzt: Tableau Server ab 2025.1 einschließlich bzw. Tableau Cloud.

### Dashboard-Zuordnung

Mit nur einer Site ist keine Zuordnung nötig — Suche und Metadaten lösen dann automatisch die einzige konfigurierte
Site auf. Mit mehreren Sites ordnet der Abschnitt **Dashboard-Zuordnung** jedes eingebundene Dashboard genau einer
Site zu (Auswahl aus den bereits registrierten Dashboards). Jeder Eintrag zeigt Name, die letzten acht Zeichen des
Registrierungsschlüssels und die letzte Nutzung; den vollständigen Schlüssel sieht der Autor in den Einstellungen der
Extension („Zuordnung: dashboard:…“). Mehrere gleichnamige Einträge entstehen durch Workbook-Kopien oder, wenn das
Workbook nach dem ersten Öffnen mit der Extension nie gespeichert wurde, durch eine neue Registrierung bei jedem
Öffnen im Bearbeitungsmodus. Fragt ein Anwender aus einem nicht zugeordneten
Dashboard nach Tableau-Server-Inhalten, erscheint die Meldung „Dashboard ist keiner Tableau-Site zugeordnet — im
Admin unter Tableau Server zuordnen.“ statt eines Suchergebnisses.

**Der Autor ordnet selbst zu.** Öffnet der Workbook-Autor die Extension im Bearbeitungsmodus, zeigen die
Einstellungen bei mehreren konfigurierten Sites den Bereich **Tableau-Site** mit einer Auswahl (Name und
Content-URL je Site, keine Connected-App-Angaben). Voraussetzung: Enterprise-Lizenz mit `tableauServer` und `sso`,
persönliche OIDC-Anmeldung, Freigabe **Tableau-API** für die Person und ein registriertes Dashboard (die
Zuordnung „Standardanalysen pro Dashboard“ im selben Bereich). Die Extensions API nennt die Site des Workbooks
nicht, deshalb gibt es keinen Vorschlagswert; der Autor wählt und klickt **Site zuordnen**. Die Middleware prüft
die Site-ID gegen die konfigurierten Sites und setzt die Zuordnung nur, solange noch keine besteht: Eine vom Admin
(oder früher vom Autor) gesetzte Zuordnung wird nie überschrieben, die Extension zeigt sie dann nur an. Ändern
oder entfernen kann sie ausschließlich der Admin im Abschnitt **Dashboard-Zuordnung**. Mit genau einer Site
erscheint der Bereich nicht, weil keine Auswahl nötig ist.

Den Bearbeitungsmodus kann die Middleware nicht prüfen: Die Beschränkung auf den Autor ist eine Bedienhilfe der
Extension. Serverseitig darf jede Person mit den genannten Voraussetzungen ein **registriertes**, noch nicht
zugeordnetes Dashboard als Erste zuordnen. Nicht registrierte Schlüssel lehnt die Middleware ab (`404
dashboard_unregistered`) — das bremst nur Tipp- und Zufallsschlüssel, denn registrieren kann sich jede angemeldete
Person selbst. Gegen gezielten Missbrauch begrenzt sie die Zuordnungsversuche auf 10 je Person und Stunde (`429
site_assignment_rate_limited`, je Prozess) und nimmt ab 2000 Zuordnungen keine Autoren-Zuordnungen mehr an (`409
site_assignment_limit`, die Extension verweist dann an den Admin). Eine falsche Zuordnung korrigiert der Admin;
Daten liest Tableau auch dann nur mit der persönlichen Identität der fragenden Person auf der zugeordneten Site.

## Was der persönliche Test macht

Der Button öffnet synchron ein Popup und startet darin den bestehenden OIDC Authorization-Code-Flow mit PKCE. Der Callback wird nur vom exakten Seiten-Origin und dem gestarteten Popup akzeptiert. Der Code wird über `/api/auth/exchange` gegen ein kurzlebiges ID-Token getauscht; dieses Token bleibt nur im Speicher der laufenden Browser-Operation.

Der persönliche Check ruft danach `/api/tableau-server/check` auf. Der Server prüft:

- Tableau-Server-Version mindestens `2025.1`.
- REST API mindestens `3.25`. Antwortet der Server auf die feste Request-Version mit Tableau-Fehler `404001`, erscheint `TABLEAU_VERSION_UNSUPPORTED`.
- Lesbarkeit der vier Primitives `workbooks`, `views`, `projects` und `datasources`; zusammen mit `serverinfo` erscheinen fünf Status-Einträge.

Das Ergebnis nennt Versionen und einzelne Probe-Status. Erfolg wird nur bei `stage: "connection"`, `ok: true` und ausschließlich erfolgreichen Probes angezeigt.

## Serverseitiger Datenzugriff aktivieren (W5)

Für `tableau_view_data` (Summary-Daten einer View außerhalb des aktuellen Dashboards) zusätzlich je
Site den Schalter **„Serverseitige Daten erlauben“** aktivieren. Das bewirkt zwei Dinge:

1. Die Connected App dieser Site muss zusätzlich zu `tableau:content:read` den Scope
   `tableau:views:download` erlauben (Direct Trust und OAuth 2.0 Trust gleichermaßen).
2. Der jeweilige Tableau-Nutzer braucht auf der betroffenen View die Tableau-Berechtigung
   **„Zusammenfassungsdaten herunterladen“** — ohne sie schlägt der Lesezugriff serverseitig fehl,
   unabhängig von den übrigen Freigaben.

Zusätzlich nötig, jeweils serverseitig geprüft: Enterprise-Lizenz mit `serverData`, die Freigabe
**„Serverdaten“** je Person unter „Benutzer & Zugriff“ und die einmalige Einwilligung der Person in der
Extension. Details zu Fehlercodes, Endpunkten und dem Audit-Log stehen in
[tableau-server.md](tableau-server.md#serverseitiger-datenzugriff-w5).

## Datenquellen abfragen aktivieren (W8)

Damit der Chat (vor allem der Untersuchen-Modus „Gesamte Umgebung“) veröffentlichte
Datenquellen mit eigenen Abfragen lesen kann, je Site zusätzlich den Schalter **„Datenquellen
abfragen“** aktivieren. Voraussetzungen:

1. Tableau Cloud oder Tableau Server ab 2025.1 (VizQL Data Service). Ältere Server werden nicht unterstützt.
2. Die Connected App dieser Site erlaubt zusätzlich den Scope `tableau:viz_data_service:read`.
3. Der jeweilige Tableau-Nutzer hat auf der Datenquelle die Berechtigung **„API-Zugriff“**.

Zusätzlich gelten dieselben Freigaben wie oben (Lizenz `serverData`, Freigabe „Serverdaten“) und
eine eigene, einmalige Einwilligung der Person zu Datenquellen-Abfragen in der Extension.

## Workbook-Datenquellen

Für interaktive Quellen in veröffentlichten Workbooks ab Tableau 2026.2 gelten zusätzlich die
[Tableau-Voraussetzungen](https://help.tableau.com/current/api/vizql-data-service/en-us/docs/vds_configuration.html).

- Der Entra-Claim für den Tableau-Anmeldenamen muss durch den IdP kontrolliert und eindeutig sein.
  Die Connected App muss die Tableau-Origin als Einbettungsdomain sowie `tableau:views:embed` erlauben.
  Nur persönliche JWT-Anmeldung verwenden. Keine Gastansicht oder automatische Anmeldung eines Systemkontos.
- Auf dem Workbook braucht die Person **View**, **API Access** und **Full Data Query**. Bei einer
  angebundenen veröffentlichten Quelle zusätzlich **View**, **API Access** und **Connect** auf der Quelle.
  Bestehende Einwilligungen nur für veröffentlichte Quellen gelten weiter. Die erste Workbook-Abfrage
  erfordert den erweiterten Einwilligungstext. Ein Widerruf von Serverdaten sperrt beide Zugriffe.
- Auf dem Middleware-Host einen aktuellen Chromium mit aktiver Sandbox bereitstellen. Die Enterprise-
  Installation enthält `playwright-core`. Bei einem separat kopierten Server-Bundle muss das Modul
  ebenfalls auflösbar sein. `OVP_WORKBOOK_CHROMIUM` auf den absoluten Programmpfad setzen.
  Für Container das Enterprise-Image mit `docker build --build-arg WORKBOOK_BROWSER=true -t openvizpilot:workbook .`
  bauen. Die Middleware erkennt den mitgelieferten Browser automatisch. Für Helm den Wert
  `app.workbookChromium=/usr/bin/chromium` setzen.
  Das Standardimage enthält keinen Browser. Der Helm-Schalter stellt temporären Speicher im RAM bereit.
- Die Laufzeit braucht ausreichend Arbeitsspeicher, ein beschreibbares temporäres Verzeichnis und
  Unterstützung für die Chromium-Sandbox. Browser-Netzzugriff auf den konfigurierten Tableau-Ursprung
  beschränken. Die Middleware erlaubt keine externen Embedding-Skripte oder Login-Weiterleitungen.
  Workbooks mit separater interaktiver Datenbankanmeldung sind nicht automatisierbar.
- Vor der Freigabe mit zwei Testpersonen und unterschiedlichen Zeilenrechten dieselbe Abfrage prüfen.
  Zusätzlich einen Benutzer ohne Workbook-Zugriff, eine entzogene Freigabe und eine falsche Site testen.

### Docker Compose mit Workbook-Browser

Das Standardprofil von Docker kann die Chromium-Sandbox blockieren. Für den optionalen Browser das
[Playwright-Profil](https://playwright.dev/docs/docker) für die verwendete Version prüfen und im
Enterprise-Checkout vorbereiten. Das Hilfsskript verifiziert den SHA-256-Wert und ergänzt `chroot`
für den Browser-Namespace. Der Container läuft weiter als Benutzer `node` ohne Linux-Capabilities.

```sh
curl -fsSL https://raw.githubusercontent.com/microsoft/playwright/v1.66.0/utils/docker/seccomp_profile.json -o playwright-profile.json
export WORKBOOK_SECCOMP="$PWD/workbook-seccomp.json"
node ee/scripts/workbook-seccomp.mjs playwright-profile.json > "$WORKBOOK_SECCOMP"
docker compose -f deploy/compose/compose.yaml -f ee/compose.workbook.yaml config --quiet
```

Für den Betrieb dieselben beiden Compose-Dateien mit dem gebauten Image verwenden. Der Zusatz
stellt ein temporäres Dateisystem für die Browser-Profile bereit. In Kubernetes muss die Plattform
eine kompatible Seccomp-Konfiguration bereitstellen. Die Sandbox bleibt eingeschaltet.

### Freigabe und Beispiel

Im Admin-Bereich unter Tableau Server die Site bearbeiten. **Datenquellen abfragen** schaltet die
veröffentlichten Quellen frei. **Eingebettete Workbook-Datenquellen abfragen** bei Bedarf zusätzlich
aktivieren. Der Hinweis zum Browser zeigt an, ob Programm und Treiber installiert sind. Erst eine
Abfrage prüft die tatsächliche Sitzung und die Benutzerrechte.

Für „Wie viel Umsatz hat mein Vertriebspartner XY gemacht?“ reicht eine freigegebene veröffentlichte
Quelle mit den passenden Feldern aus. OpenVizPilot kann die Kennzahl in Tableau summieren und dabei
den Vertriebspartner auf XY filtern. Leere Ergebnisse belegen keinen Umsatz von null.

## Suche und Chat

Die Chat-Tools (`tableau_server_search`, `tableau_metadata_search`, `tableau_metadata_field`, `tableau_datasource_search`, `tableau_view_data`, `tableau_datasource_fields`, `tableau_datasource_query`), ihre Parameter und die geltenden Such-/Metadaten-Limits stehen in [tableau-server.md](tableau-server.md). Voraussetzung ist die per-Nutzer-Freigabe **Tableau-API** (siehe [user-approvals.md](user-approvals.md)) zusätzlich zu Lizenz, OIDC-Mapping und Site-Zuordnung.

Suchtreffer und Metadaten werden als Tool-Ergebnisse an den konfigurierten LLM-Anbieter übermittelt (Content-Namen, Tags, Owner-/Projektangaben, Quelllinks, Formeln). Das ist bei der Freigabe des Anbieters und seiner Datenverarbeitung zu berücksichtigen. Tableau-Tokens und Connected-App-Secrets werden nicht mitgesendet.

## Betrieb und Fehlerbehandlung

- Konfigurationen werden mit Revision gespeichert. Bei HTTP 409 neu laden und Änderungen erneut anwenden.
- Secret-Werte stehen weder in Settings, API-Antworten noch Logs. Im Web gespeicherte Secrets liegen AES-256-GCM-verschlüsselt in der Datenbank (Schlüssel: SHA-256 von `OVP_SECRET_KEY`); ohne diese Umgebungsvariable sind die Secret-Felder deaktiviert und nur Env-Secret-Referenzen nutzbar. Mit `OVP_SECRET_KEY` liegt auch der private EAS-Schlüssel (OAuth 2.0 Trust) verschlüsselt in der Datenbank; ein vorhandener Klartext-Schlüssel wird beim nächsten Lesen umgestellt. Wird `OVP_SECRET_KEY` danach geändert oder entfernt, ist der EAS-Schlüssel nicht mehr lesbar: OAuth-2.0-Trust-Sites sind dann nicht nutzbar, und die öffentliche Discovery-/JWKS-Adresse antwortet mit 404. Abhilfe ist der ursprüngliche `OVP_SECRET_KEY`. Ist er verloren, ersetzt `POST /api/admin/tableau-server/eas-key/replace` mit `{"confirm":true}` den Schlüssel (nur mit Admin-Anmeldung und gesetztem `OVP_SECRET_KEY`; ein lesbarer Schlüssel wird mit 409 abgelehnt). Die Issuer-URL bleibt gleich, die Key-ID ändert sich; Tableau muss die JWKS danach neu abrufen, bis dahin können Anmeldungen scheitern. Logs enthalten nur Operationsstatus, pseudonyme Nutzerkennung, Dauer und Ergebniscode.
- Tableau-Session-Credentials bleiben im Prozessspeicher und werden bei Ablauf, Konfigurationswechsel, Abschalten oder Logout best effort abgemeldet.
- Sign-in-JWTs sind auf höchstens 60 Sekunden ausgelegt. Credentials-Tokens bleiben höchstens fünf Minuten im Prozessspeicher und nie länger als die OIDC-Identität gültig ist.
- Der Hintergrundabgleich prüft aktive Verbindungen alle 30 Sekunden. Auf anderen Replicas kann ein Config-/Lizenzwechsel wegen des bestehenden Auth-State-Caches bis zu etwa 15 Sekunden später wirksam werden.
- Logout ist best effort: lokale Credentials werden verworfen und Tableau-Sign-out versucht. Lokales Löschen widerruft weder ein OIDC-ID-Token beim IdP noch garantiert es bei Netzwerkausfall eine sofortige Tableau-Revokation.
- Bei Secret-Rotation neue Secret-ID und Env-Secret bereitstellen, alle Replicas neu starten, Konfiguration speichern und das alte Secret erst danach in Tableau zurückziehen. Alte lokale Sessions werden unbrauchbar; ein fehlgeschlagener Sign-out ist möglich.
- Connection- und Suchoperationen werden nach 10 Sekunden abgebrochen und als `TABLEAU_TIMEOUT` gemeldet (`TABLEAU_ABORTED` nur bei Abbruch durch den Aufrufer). Responses sind zusätzlich größenbegrenzt; Redirects und unsichere Ziele werden abgewiesen.
- Bei OIDC-, TLS-, Berechtigungs-, Versionierungs- oder REST-Fehlern zeigt die Anwendung eine bereinigte Fehlermeldung. Rohantworten von Tableau werden nicht weitergereicht.
- Reload, Save, Reset und ungespeicherte Feldänderungen brechen einen laufenden Browser-Test ab und verwerfen sein Ergebnis.

Weitere technische Details — Sicherheitsmodell, Chat-Tools, HTTP-Endpunkte, Limits und Mindestversion — stehen in [tableau-server.md](tableau-server.md).
