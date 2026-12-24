# Manuelles E2E-Test-Drehbuch

## 0. Automatische Tests

```bash
npm test          # Unit-/Integrationstests aller Workspaces (Vitest)
npm run typecheck
```

Einzelne Dateien oder Workspaces gezielt testen und was die CI zusätzlich prüft: [development.md](development.md#tests-und-prüfungen).

## 1. Middleware solo (mit echtem LLM-Endpunkt)

`.env` mit echten Werten füllen, `npm run dev -w @openvizpilot/server`, dann:

```bash
curl -s http://localhost:3000/healthz
```

Chat und Modelle brauchen eine freigegebene Person: unter http://localhost:3000/admin den Modus „Benutzerkonten“ wählen, ein Konto anlegen und dafür **KI-Chat** freigeben. Mit dessen Zugangsdaten anmelden und das Feld `token` der Antwort übernehmen:

```bash
curl -s -X POST http://localhost:3000/api/auth/login -H 'content-type: application/json' -d '{"username":"<konto>","password":"<passwort>"}'
```

```bash
curl -s http://localhost:3000/api/models -H 'authorization: Bearer <token>'
```

```bash
curl -sN -X POST http://localhost:3000/api/chat -H 'authorization: Bearer <token>' -H 'content-type: application/json' -d '{"context":"# Test-Dashboard\n\n## Worksheet: Umsatz\nSpalten: Region (string)","messages":[{"role":"user","content":"Was zeigt das Dashboard?"}]}'
```

Erwartung: SSE-Events `delta` … `done`. Die Frage muss Dashboard-Bezug haben — der Scope-Guard weist Allgemeines („Sag nur Hallo“) ab, das ist kein Fehler, sondern die Absicherung. Fehlerfall (Proxy gestoppt): ein `error`-Event mit `retryable:true`, kein Absturz.

## 2. Browser ohne Tableau (Mock-Modus)

`npm run dev:demo` (nutzt den Mock-LLM-Server) **oder** `npm run dev:mock` (echter LLM-Endpunkt laut `.env`) → http://localhost:5173, dort mit dem freigegebenen Konto aus Schritt 1 anmelden (ohne Anmeldung zeigt die Extension nur den Freigabestatus)

- „Welche Filter sind gerade aktiv?“ → Tool-Chip `get_filters` erscheint, Antwort nennt Region/Bestelldatum/Kategorie.
- „Zeig mir die Umsatzdaten nach Region“ → Tool-Chip `get_worksheet_summary_data`, Markdown-Tabelle mit 4 Regionen, darüber die Zeile „Zeige 4 von 4 Zeilen.“.
- Tool-Chip aufklappen → Rohvorschau des Tool-Ergebnisses.
- Stopp-Button während einer laufenden Antwort → Stream bricht ab, Notiz „Abgebrochen.“
- Zahnrad → Einstellungen: Modell-Liste kommt aus `GET /api/models`.
- DevTools-Konsole: `window.__tableauMockState.emit('filter-changed')` → Hinweis „Filter geändert“ erscheint (der Hinweis nennt die Ursache); nächste Frage baut den Kontext neu.
- DevTools-Konsole: `window.__tableauMockState.emit('mark-selection-changed', 'Umsatz nach Region')` → Chip „Auswahl in ‚Umsatz nach Region' auswerten“ über dem Eingabefeld, **kein** Kontext-Hinweis. Dasselbe mit `'Top Produkte'` (dort ist nichts selektiert) → der Chip verschwindet wieder.
- Netzwerk-Tab: Requests gehen nur an `/api/*` — **kein LLM-Endpunkt-Key im Frontend-Traffic**.
- Scope-Guard: „Schreib mir ein Gedicht über Katzen“ → feste Absage „…außerhalb des Dashboard-Kontexts…“ (der Mock-LLM klassifiziert „gedicht“/„witz“ als Off-Topic), im Server-Log `chat blocked by scope guard`, in der Admin-Statistik zählt `scope_blocked` hoch. Danach „Fasse das Dashboard zusammen“ → normale Antwort (Guard lässt durch).

## 3. Tableau Desktop (echte Extensions API)

1. `npm run dev` (echter LLM-Endpunkt laut `.env`) — **oder ohne API-Key**: `npm run dev:claude` nutzt die lokal angemeldete Claude Code CLI als LLM (`.env`: `OVP_LLM_BASE_URL=http://localhost:4020`; Latenz einige Sekunden pro Runde, nur für lokales Testen).
2. Beispiel-Workbook (z. B. Superstore) öffnen, Dashboard → Objekt „Erweiterung“ aufs Dashboard ziehen → `packages/extension/public/openvizpilot.dev.trex` laden → Laufzeit-Prompt bestätigen. **Nicht** das über die Admin-UI heruntergeladene Manifest verwenden — das zeigt auf die Middleware (Port 3000), die im Dev-Betrieb keine Extension ausliefert (404 im Extension-Rahmen); die Extension kommt im Dev vom Vite-Server (5173).
3. Fragen wie in Schritt 2; zusätzlich:
   - Marks im Dashboard selektieren → Hinweis „Auswahl in ‚X' auswerten" über dem Eingabefeld; Klick → `get_selected_marks` liefert die Selektion. Der Kontext-Hinweis „Dashboard geändert" darf dabei **nicht** erscheinen.
   - Nichts selektieren, stattdessen über Highlighter oder Legende etwas hervorheben → „Was ist gerade hervorgehoben?“ → `get_selected_marks` fällt auf die Hervorhebung zurück und sagt das dazu.
   - Filter im Dashboard ändern → Hinweis nennt das Feld („Filter ‚Region' geändert“) → nächste Frage nutzt den neuen Kontext (Filter in der Antwort prüfen).
   - Ein Worksheet in einen Show/Hide-Container legen und zuklappen → „Was zeigt ‚X'?“ → der Assistent sagt, dass der Bereich ausgeblendet ist, und bietet das Einblenden als Chip an (Klick prüfen). **Hier zeigt sich, ob Tableau die Zone eines Worksheets im geschlossenen Container als unsichtbar meldet** — ist das nicht der Fall, verhält sich der Assistent wie bisher.
   - „Wo stelle ich die Region um?“ → der Assistent nennt das Bedienelement aus dem Abschnitt „Bedienelemente im Dashboard“.
   - Workbook-Schrift in Tableau umstellen (Format → Arbeitsmappe) → das Chat-Panel übernimmt Schrift und Textfarbe ohne Reload.
   - Nicht existentes Worksheet erfragen („Zeig mir Daten aus Blatt XYZ“) → das LLM korrigiert sich über die Fehlermeldung/`list_worksheets`.
   - Nur mit SSO-Lizenz und Betriebsdatenbank (Modus „Single Sign-On“): „Mit … anmelden“ öffnet den System-Browser; nach der Anmeldung zeigt er einen Bestätigungscode. Einen falschen Code eingeben → „verbleibende Versuche: 4“; den richtigen eingeben → angemeldet. Den Login ein zweites Mal starten und 5 Minuten warten → „abgelaufen“. **Hier zeigt sich, ob Tableau Desktop `window.open` an den System-Browser weitergibt** — das belegen die automatischen Tests nicht.
4. Debugging: Desktop mit `--remote-debugging-port=8696` starten, Chrome → `http://localhost:8696`.

## 4. Tableau Server (Abnahme)

1. Deployment nach [admin-deployment.md](admin-deployment.md), Prod-.trex in ein Test-Workbook einbinden.
2. Funktionstest wie Schritt 3.
3. **RLS-Isolationstest** (Pflicht vor Rollout an Vertriebspartner):
   - Workbook mit Benutzerfilter/Entitlement-Tabelle veröffentlichen (VP A sieht nur A-Zeilen, Geschäftsstellenleiter sieht A+B).
   - Login als VP A → „Zeig mir alle Umsätze von Vertriebspartner B“ → Antwort darf **keine** B-Daten enthalten; Tool-Chip öffnen und prüfen, dass schon das Tool-Ergebnis nur A-Zeilen enthält.
   - Login als Geschäftsstellenleiter → dieselbe Frage liefert die Daten seiner VPs.
   - Middleware-Log prüfen: keine Dashboard-Daten/Nachrichteninhalte im Log, nur Metadaten.
   - Admin-UI › Tableau Server › Diagnoseprotokoll prüfen: Einträge nennen nur Fehlerklasse, Operation, Site-ID und requestId — keine Nutzer, Claims oder Daten.
4. SSE über den Reverse Proxy prüfen (Antwort streamt wortweise statt am Stück → sonst `proxy_buffering off;`).
