import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { adminPageHtml } from '../src/admin-page';
import { createApp } from '../src/app';
import { loadEnv } from '../src/env';
import { authSettings, htmlReply, jsonReply, networkError, openAdminPage } from './admin-page-harness';

describe('admin presentation', () => {
  it('gates dashboard editing on a selection and guards unsaved changes', () => {
    expect(adminPageHtml).toContain('id="playbook-editor" class="form-section" disabled');
    expect(adminPageHtml).toContain('Ungespeicherte Dashboard-Analysen verwerfen?');
    expect(adminPageHtml).not.toContain('id="playbook-load"');
    expect(adminPageHtml).not.toContain('id="playbook-list"');
  });

  it('uses a masked password dialog and a native user creation form', () => {
    expect(adminPageHtml).toContain('<dialog id="user-password-dialog" aria-labelledby="user-password-title">');
    expect(adminPageHtml).toContain('type="password" id="user-password-value"');
    expect(adminPageHtml).toContain('<form id="create-user-form">');
    expect(adminPageHtml).not.toContain('window.prompt(');
  });

  it('labels account and extension inputs and groups settings in responsive forms', () => {
    for (const id of ['new-username', 'new-display-name', 'new-password', 'trex-url']) {
      expect(adminPageHtml).toContain(`for="${id}"`);
    }
    expect(adminPageHtml).toContain('<fieldset class="form-section"><legend>Lizenzschlüssel eintragen oder ersetzen</legend>');
    expect(adminPageHtml).toContain('class="form-grid"');
    expect(adminPageHtml).toContain('type="url" id="trex-url"');
  });

  it('shows the licence card with activation state, refresh and offline activation', () => {
    expect(adminPageHtml).toContain('<div id="license-card" hidden>');
    // Ausstehende Aktivierung: deutlicher Hinweis mit beiden Wegen (online / Offline-Lease).
    expect(adminPageHtml).toMatch(/<p id="license-pending" class="banner" role="alert">[^]*?noch nicht aktiviert[^]*?werkworks\.de[^]*?Offline-Aktivierung[^]*?<\/p>/);
    expect(adminPageHtml).toContain("'banner' + (lic.leaseState === 'pending' ? ' error' : '')");
    expect(adminPageHtml).toContain("lic.leaseOffline ? 'Offline-Lease bis ' : 'Aktiv bis '");
    for (const id of ['lic-licensee', 'lic-id', 'lic-env', 'lic-inst', 'lic-inst-full', 'lic-lease', 'lic-valid', 'lic-features']) {
      expect(adminPageHtml).toContain(`id="${id}"`);
    }
    // Tooltips im bestehenden Muster: Umgebung, Installation-ID (gekürzt, voll im Tooltip), Aktivierung, Lease-Feld.
    for (const id of ['help-lic-env', 'help-lic-inst', 'help-lic-lease', 'help-lic-lease-paste']) {
      expect(adminPageHtml).toMatch(new RegExp(`<span role="tooltip" id="${id}" class="help-tip">`));
    }
    expect(adminPageHtml).toContain('<button id="license-refresh">Jetzt aktualisieren</button>');
    expect(adminPageHtml).toContain('<details class="setup-steps" id="offline-activation"');
    expect(adminPageHtml).toContain('id="activation-request-download"');
    expect(adminPageHtml).toContain('<textarea id="license-lease"');
    expect(adminPageHtml).toContain('id="license-lease-save"');
    expect(adminPageHtml).toContain("adminFetch('/license/refresh', { method: 'POST' })");
    expect(adminPageHtml).toContain("adminFetch('/license/activation-request')");
    expect(adminPageHtml).toContain("adminFetch('/license/lease', jsonRequest('PUT'");
    expect(adminPageHtml).toContain('<code>OVP_ENVIRONMENT</code> (nur per Env)');
  });

  it('warns during the 7-day subscription grace period after licence expiry, separate from the lease grace banner', () => {
    expect(adminPageHtml).toContain('<p id="license-subscription-grace" class="banner error" role="status" hidden></p>');
    expect(adminPageHtml).toContain('graceBanner.hidden = !lic.subscriptionGraceUntil;');
    expect(adminPageHtml).toContain(
      "'Lizenz am ' + fmtDate(lic.validUntil) + ' abgelaufen — Enterprise-Funktionen laufen noch bis ' + fmtDate(lic.subscriptionGraceUntil) + '. Bitte Lizenz verlängern.'",
    );
  });

  it('offers deactivate/transfer for the installations of this licence and links the offline self-service page', () => {
    expect(adminPageHtml).toContain('<button id="license-deactivate">Diese Installation stilllegen</button>');
    expect(adminPageHtml).toContain('id="license-installations-body"');
    expect(adminPageHtml).toContain('id="license-installations-hint"');
    expect(adminPageHtml).toContain("adminFetch('/license/installations')");
    expect(adminPageHtml).toContain("adminFetch('/license/deactivate', jsonRequest('POST', { confirm: true }))");
    expect(adminPageHtml).toContain("adminFetch('/license/transfer', jsonRequest('POST', { installationId: full }))");
    // Bestätigungsdialoge vor beiden zerstörerischen Aktionen.
    expect(adminPageHtml).toMatch(/window\.confirm\('Diese Installation stilllegen\?/);
    expect(adminPageHtml).toMatch(/window\.confirm\('Die Installation ' \+ short \+ ' verliert ihre Enterprise-Funktionen beim nächsten Heartbeat\. Fortfahren\?'\)/);
    // Nur der initiale Admin darf stilllegen/übertragen — die UI spiegelt das serverseitige `initial_admin_required`.
    expect(adminPageHtml).toMatch(/adminMe && adminMe\.role === 'initial'/);
    // Offline-Aktivierung: Link auf die neue Selbstbedienungsseite von werkworks.de.
    expect(adminPageHtml).toContain('href="https://werkworks.de/ovp-lizenz/offline.php"');
  });

  it('groups the navigation by task and lands on the overview', () => {
    const nav = adminPageHtml.match(/<nav aria-label="Administration">[\s\S]*?<\/nav>/)?.[0] ?? '';
    const groups = [...nav.matchAll(/<p class="nav-group">([^<]+)<\/p>/g)].map(match => match[1]);
    expect(groups).toEqual(['Verwaltung', 'Daten &amp; KI', 'Dashboard', 'Betrieb']);
    const targets = [...nav.matchAll(/href="#([a-z-]+)"/g)].map(match => match[1]);
    expect(targets).toEqual([
      'overview-admin', 'license-admin', 'auth-admin', 'users-admin',
      'tableau-server-admin', 'mcp-admin', 'models-admin', 'metrics-admin',
      'extension-admin', 'playbooks-admin', 'commands-admin',
      'usage-admin', 'watch-admin', 'tableau-audit-admin',
    ]);
    const mobile = adminPageHtml.match(/<select id="admin-navigation"[^>]*>([^]*?)<\/select>/)?.[1] ?? '';
    expect([...mobile.matchAll(/<option value="([^"]+)"/g)].map(m => m[1])).toEqual(targets);
    // Erste Option = Standardansicht nach dem Login.
    expect(adminPageHtml).toMatch(/<select id="admin-navigation"[^>]*>\s*<optgroup label="Verwaltung"><option value="overview-admin">/);
    // Tableau-Sites und MCP-Bereiche heißen verschieden — kein zweites „Sites“ mehr in der Navigation.
    expect(nav).toContain('MCP-Quellen');
    expect(nav).not.toContain('MCP &amp; Sites');
    expect(nav).toContain('Benutzer &amp; Zugriff');
  });

  it('shows the Enterprise badge on the page title instead of a second heading in EE sections', () => {
    for (const target of ['mcp-admin', 'watch-admin', 'tableau-audit-admin']) {
      expect(adminPageHtml).toContain(`<option value="${target}" data-ee="true">`);
    }
    // Tableau Server: Navigation bleibt kurz, der Seitentitel benennt die Verbindung.
    expect(adminPageHtml).toContain('<option value="tableau-server-admin" data-ee="true" data-title="Tableau-Verbindung">Tableau Server</option>');
    expect(adminPageHtml).toContain("document.getElementById('view-title-text').textContent = option.dataset.title || option.textContent;");
    expect(adminPageHtml).toContain('<span id="view-badge" class="view-badge" hidden>Enterprise</span>');
    expect(adminPageHtml).toContain("document.getElementById('view-badge').hidden = option.dataset.ee !== 'true';");
    // Kein Abschnitt wiederholt den Seitentitel sichtbar: die erste h2 je Abschnitt ist nur für Screenreader.
    for (const id of ['overview', 'license', 'auth', 'users', 'commands', 'playbooks', 'metrics', 'models', 'extension', 'usage']) {
      expect(adminPageHtml, id).toContain(`<h2 id="${id}-heading" class="visually-hidden">`);
    }
  });

  it('summarises the setup state on the overview with worded status chips and links', () => {
    for (const [key, href] of [['license', 'license-admin'], ['publicUrl', 'auth-admin'], ['auth', 'auth-admin'], ['access', 'users-admin'], ['tableau', 'tableau-server-admin'], ['models', 'models-admin'], ['llm', 'models-admin']]) {
      expect(adminPageHtml).toMatch(new RegExp(`<li class="status-row" data-key="${key}">[^]*?<a class="status-link" href="#${href}">`));
    }
    expect(adminPageHtml).toContain("var overviewLabels = { ok: 'Bereit', warn: 'Unvollständig', error: 'Fehler', off: 'Nicht aktiv' };");
    expect(adminPageHtml).toContain('function overviewSet(key, level, text)');
    // Zustand nie nur über Farbe: jede Stufe hat ein Symbol und ein Wort.
    expect(adminPageHtml).toContain('.status-chip[data-level="error"]::before { content: \'✕\'; }');
    expect(adminPageHtml).toContain("pending + ' Personen warten auf Freigabe.'");
  });

  it('shows LLM figures first on the overview and version plus a click-only update check as tiles on the licence page', () => {
    for (const id of ['kpi-questions', 'kpi-calls', 'kpi-tokens-in', 'kpi-tokens-out', 'kpi-latency', 'kpi-errors', 'sys-version', 'sys-edition', 'update-check', 'update-result']) {
      expect(adminPageHtml, id).toContain(`id="${id}"`);
    }
    // LLM-Kennzahlen stehen vor dem Stand der Einrichtung; Version & Updates liegen als Kacheln unter „Lizenz & Aktivierung“.
    expect(adminPageHtml).toMatch(/id="overview-admin"[\s\S]*?LLM-Betrieb \(letzte 7 Tage\)[\s\S]*?Stand der Einrichtung[\s\S]*?id="overview-list"/);
    expect(adminPageHtml).toMatch(/<ul class="status-list" id="license-tiles">[\s\S]*?id="sys-version"[\s\S]*?id="update-check"[\s\S]*?<\/ul>/);
    expect(adminPageHtml).not.toContain('id="update-howto"');
    expect(adminPageHtml).toContain('<li class="status-row" data-key="llm">');
    expect(adminPageHtml).toContain("adminFetch('/stats?days=7')");
    expect(adminPageHtml).toContain("adminFetch('/upstream-models')");
    expect(adminPageHtml).toContain("adminFetch('/system')");
    // Die Update-Prüfung läuft nur auf Klick — beim Laden der Seite nie.
    const loadAll = adminPageHtml.match(/function loadAll\(\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(loadAll).not.toContain('update-check');
    expect(adminPageHtml).toMatch(/getElementById\('update-check'\)\.addEventListener\('click'[\s\S]*?adminFetch\('\/update-check'\)/);
    // Nutzung zeigt sprechende Namen statt Metrik-IDs.
    expect(adminPageHtml).toContain("h3.textContent = metricLabels[metric] || metric;");
  });

  it('saves the licence separately from the sign-in settings', () => {
    expect(adminPageHtml).toContain('<button class="primary" id="save-license">Lizenz prüfen &amp; speichern</button>');
    // Anmeldung: Kacheln auf der Seite, je Einstellung ein eigener Formular-Dialog.
    for (const id of ['auth-mode-dialog', 'auth-url-dialog', 'oidc-dialog']) expect(adminPageHtml).toContain(`<dialog id="${id}"`);
    for (const id of ['auth-mode-edit', 'auth-url-edit', 'oidc-edit']) expect(adminPageHtml).toContain(`id="${id}"`);
    expect(adminPageHtml).not.toContain('id="save-auth"');
    const saveAuth = adminPageHtml.match(/function saveAuth\(dialog\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(saveAuth).toContain('putAuthSettings(body, dialogBanner(dialog)');
    expect(saveAuth).not.toContain('license');
    // Die Lizenz-Karte speichert mit dem bereits gültigen Modus, nie mit dem Formularstand unter „Anmeldung“.
    expect(adminPageHtml).toContain('return putAuthSettings({ mode: mode, license: license }, licenseBanner, okText, loadInstallations);');
    expect(adminPageHtml).toContain('if (lastAuthData.stored && lastAuthData.stored.mode) return lastAuthData.stored.mode;');
    expect(adminPageHtml).toContain('bitte auch die Lizenz per Env setzen (OVP_LICENSE)');
    // Zurücksetzen löscht auch den gespeicherten Lizenzschlüssel — das steht im Dialog und daneben.
    expect(adminPageHtml).toMatch(/window\.confirm\('Alle Anmelde- und Lizenzeinstellungen der Admin-UI verwerfen \(auch den hier gespeicherten Lizenzschlüssel\)/);
    expect(adminPageHtml).toMatch(/<div class="danger-zone">[\s\S]*?id="reset-auth"/);
  });

  it('walks through single sign-on in numbered steps with visible prerequisites', () => {
    expect(adminPageHtml).toMatch(/<ol class="setup-flow">[\s\S]*?Redirect-URI beim Identity-Provider registrieren[\s\S]*?Werte vom Identity-Provider eintragen[\s\S]*?Speichern und Personen freischalten/);
    expect(adminPageHtml).toContain('<p id="oidc-license-hint" class="banner error" role="status" hidden>Single Sign-On braucht eine gültige Enterprise-Lizenz mit „sso“. <a href="#license-admin">Zur Lizenz</a></p>');
    expect(adminPageHtml).toContain("document.getElementById('oidc-license-hint').hidden = authMode.value !== 'oidc' || hasSso;");
    // „Offen“ erklärt sich sichtbar, nicht nur im Tooltip.
    expect(adminPageHtml).toContain('<p id="auth-mode-none-hint" class="hint error" hidden>Ohne Anmeldung gibt es keine Anwenderidentität');
    expect(adminPageHtml).toContain("document.getElementById('oidc-setup').open = !oidc;");
  });

  it('tells Entra admins to use the Web platform with a client secret, because the middleware redeems the code', () => {
    const entra = adminPageHtml.match(/<ol id="oidc-setup-entra">[\s\S]*?<\/ol>/)?.[0] ?? '';
    expect(entra).toContain('<strong>Web</strong>');
    expect(entra).toContain('AADSTS9002327');
    expect(entra).toContain('„Neuer geheimer Clientschlüssel“');
    expect(entra).not.toContain('Kein Client-Secret anlegen');
    expect(adminPageHtml).toContain('<p id="oidc-entra-secret-hint" class="hint error" style="grid-column: 1 / -1; margin: 0;" hidden>Entra ID braucht ein Client-Secret');
    expect(adminPageHtml).toContain("document.getElementById('oidc-entra-secret-hint').hidden = !entra || stored || fromEnv || Boolean(oidcClientSecret.value);");
    expect(adminPageHtml).toContain("fromEnv ? 'aus OVP_OIDC_CLIENT_SECRET (Env)'");
  });

  it('opens the admin SSO popup synchronously on the click and navigates it after the PKCE hash', () => {
    const handler = adminPageHtml.match(/getElementById\('sso-submit'\)\.addEventListener\('click'[\s\S]*?\n  \}\);/)?.[0] ?? '';
    const openAt = handler.indexOf("window.open('about:blank', 'openvizpilot-admin-login'");
    expect(openAt).toBeGreaterThan(-1);
    expect(openAt).toBeLessThan(handler.indexOf("crypto.subtle.digest('SHA-256'"));
    expect(handler).toContain('popup.location.href = url.toString();');
    expect(handler).toContain('if (!popup.closed) popup.close();');
  });

  it('offers labeled first-run and login forms with matching password limits', () => {
    expect(adminPageHtml).toContain('<form id="gate-setup" hidden>');
    expect(adminPageHtml).toContain('<form id="gate-login" hidden>');
    for (const id of ['setup-password', 'setup-confirm', 'login-password']) {
      expect(adminPageHtml).toContain(`for="${id}"`);
      expect(adminPageHtml).toMatch(new RegExp(`id="${id}"[^>]*required[^>]*maxlength="200"`));
    }
    expect(adminPageHtml).toContain('id="gate-error" class="banner error" role="alert"');
  });

  it('offers a user-account login (local form or SSO popup) next to token/password', () => {
    expect(adminPageHtml).toContain('<div id="gate-user" hidden>');
    expect(adminPageHtml).toContain('<form id="gate-user-login" hidden>');
    for (const id of ['user-login-name', 'user-login-password']) {
      expect(adminPageHtml).toContain(`for="${id}"`);
      expect(adminPageHtml).toMatch(new RegExp(`id="${id}"[^>]*required`));
    }
    expect(adminPageHtml).toContain('<button class="primary" id="sso-submit" type="button">Mit Single Sign-On anmelden</button>');
    expect(adminPageHtml).toContain("fetch('/api/auth/config')");
    expect(adminPageHtml).toContain("fetch('/api/auth/login'");
    expect(adminPageHtml).toContain("fetch('/api/auth/exchange'");
    expect(adminPageHtml).toContain("crypto.subtle.digest('SHA-256'");
    expect(adminPageHtml).toContain("url.searchParams.set('code_challenge_method', 'S256');");
    expect(adminPageHtml).toContain("data.type !== 'openvizpilot-oidc'");
    expect(adminPageHtml).toContain("fetch('/api/admin/me', { headers: { authorization: 'Bearer ' + token } })");
    expect(adminPageHtml).toContain("'Dieses Konto hat keine Admin-Rolle.'");
  });

  it('uses the documented product logo in the admin header', () => {
    const source = adminPageHtml.match(/<div class="brand"><img src="data:image\/svg\+xml,([^"]+)"/);
    expect(source).not.toBeNull();
    const logo = readFileSync(new URL('../../../docs/images/logo.svg', import.meta.url), 'utf8');
    expect(decodeURIComponent(source![1]!)).toBe(logo.trim());
  });

  it('keeps every navigation destination unique and available in the mobile selector', () => {
    // Nur die Navigation zählt — Hilfetexte im Inhalt dürfen zusätzlich auf
    // Abschnitte verweisen (z. B. „SSO im Abschnitt Anmeldung einrichten“).
    const nav = adminPageHtml.match(/<nav aria-label="Administration">[\s\S]*?<\/nav>/)?.[0] ?? '';
    const targets = [...nav.matchAll(/href="#([a-z-]+)"/g)].map(match => match[1]);
    expect(targets).toHaveLength(14);
    expect(new Set(targets).size).toBe(14);
    for (const target of targets) {
      expect(adminPageHtml.split(`id="${target}"`)).toHaveLength(2);
      expect(adminPageHtml).toContain(`value="${target}"`);
    }
    expect(adminPageHtml).toContain('aria-label="Administration"');
    expect(adminPageHtml).toContain('aria-label="Administrationsbereich"');
  });

  it('allows the embedded font only on admin, without opening external font origins', async () => {
    const instance = createApp({ ...loadEnv({ OVP_LLM_BASE_URL: 'http://localhost:9', OVP_LLM_API_KEY: 'test', OVP_DEFAULT_MODEL: 'test', OVP_ADMIN_TOKEN: 'test-admin', MEMORY_ENABLED: 'false' }), telemetryEndpoint: '' });
    try {
      const response = await instance.app.request('/admin');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toContain("font-src 'self' data:");
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(adminPageHtml).toContain('data:font/woff2;base64,');
      const callback = await instance.app.request('/auth/callback');
      expect(callback.headers.get('content-security-policy')).not.toContain('font-src');
      // /auth/callback zeigt im Tableau-Desktop-Login den Bestätigungscode — nie rahmbar (Clickjacking).
      expect(callback.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(callback.headers.get('x-frame-options')).toBe('DENY');
    } finally {
      instance.stopHeartbeat();
      await instance.memoryStore?.close();
    }
  });
});

/**
 * Die Admin-UI ist ein TS-Template-String mit Inline-JS: ein einziges
 * falsches Escaping (z. B. "\n" statt "\\n" im Template) macht die ganze
 * Seite tot — dieser Test kompiliert das ausgelieferte Skript.
 */
describe('admin page inline script', () => {
  it('parses as JavaScript', () => {
    const match = /<script>([\s\S]*)<\/script>/.exec(adminPageHtml);
    expect(match).not.toBeNull();
    expect(() => new Function(match![1]!)).not.toThrow();
  });

  it('contains the sections the admin API serves', () => {
    for (const id of ['commands-body', 'playbook-commands-body', 'models-body', 'trex-url', 'dashboard-stats-body', 'stats-grid']) {
      expect(adminPageHtml, id).toContain(`id="${id}"`);
    }
  });

  it('renders separate local and SSO access controls with explicit grants', () => {
    expect(adminPageHtml).toContain('id="user-access-table"');
    // Kein Aktualisieren-Button: der Bereichswechsel lädt die Daten neu.
    expect(adminPageHtml).not.toContain('id="user-access-refresh"');
    expect(adminPageHtml).toContain("'users-admin': function () { loadUsers(); loadUserAccess(); },");
    expect(adminPageHtml).toContain("adminFetch('/user-access')");
    expect(adminPageHtml).toContain("adminFetch('/user-access/' + encodeURIComponent(u.id)");
    expect(adminPageHtml).toContain("'SSO · ' + (u.issuer || 'Issuer unbekannt') + ' · subject: '");
    expect(adminPageHtml).toContain("'Lokal · ' + (u.subject || u.id)");
    expect(adminPageHtml).toContain("row.user.ai === true || row.user.tableauApi === true ? 'freigegeben' : 'ausstehend'");
    expect(adminPageHtml).toContain('name.textContent = u.displayName || u.email || u.subject || u.id;');
    expect(adminPageHtml).toContain('email.textContent = u.email || \'—\';');
    expect(adminPageHtml).toContain('return loadUsers().then(loadUserAccess)');
  });

  it('lets every admin use the admin role switch and announces the signed-in admin', () => {
    expect(adminPageHtml).toContain('<span class="help-term">Admin</span><span role="tooltip" id="help-access-admin" class="help-tip">Darf die Administration bedienen und selbst Admins ernennen.</span>');
    expect(adminPageHtml).not.toContain('canGrantAdmin');
    expect(adminPageHtml).toContain("adminFetch('/me')");
    expect(adminPageHtml).toContain('<span id="admin-identity" hidden></span>');
    expect(adminPageHtml).toContain("'Angemeldet als ' + me.name");
    expect(adminPageHtml).toContain("data.code === 'not_admin'");
    expect(adminPageHtml).toContain("showGate('Dieses Konto hat keine Admin-Rolle.')");
  });

  it('adds a Serverdaten switch column (W5) enabled for every admin, unlike the Admin role switch', () => {
    expect(adminPageHtml).toContain('<span class="help-term">Serverdaten</span><span role="tooltip" id="help-access-serverdata" class="help-tip">Erlaubt der Middleware, im Namen dieser Person Summary-Daten von Tableau-Views zu lesen — nur mit Site-Schalter und Einwilligung der Person; jede Abfrage steht im Audit unter Tableau Server.</span>');
    expect(adminPageHtml).toContain("serverDataInput.setAttribute('role', 'switch');");
    expect(adminPageHtml).toContain("serverDataInput.checked = u.serverData === true;");
    // Anders als der Admin-Schalter bleibt Serverdaten für jeden Admin bedienbar.
    expect(adminPageHtml).not.toContain('serverDataInput.disabled = !canGrantAdmin');
  });
});

/**
 * Feld-Erklärungen leben in einem Hover/Fokus-Tooltip statt in Absätzen
 * (siehe Betreiber-Vorgabe: „Tausche das Fragezeichen durch ein Hover" —
 * kein sichtbares ?-Symbol mehr, Erklärung beim Überfahren des Labels bzw.
 * bei Tastaturfokus auf das zugehörige Eingabefeld). Diese Tests halten das
 * durch.
 */
describe('help tooltips', () => {
  it('has no more .help-icon buttons and anchors every tooltip in a .has-help label/header/legend', () => {
    expect(adminPageHtml).not.toContain('help-icon');
    const tooltips = [...adminPageHtml.matchAll(/<span[^>]*\brole="tooltip"[^>]*\bid="([^"]+)"[^>]*>/g)];
    expect(tooltips.length).toBeGreaterThan(0);
    // Auslöser ist nur der unterstrichene Begriff (.help-term), nicht das Feld — sonst
    // ploppt beim Überfahren des Formulars an jedem Eingabefeld ein Tooltip auf.
    const anchored = adminPageHtml.match(/<\w+[^>]*\bclass="[^"]*\bhas-help\b[^"]*"[^>]*><span class="help-term">[^<]+<\/span><span[^>]*\brole="tooltip"/g) ?? [];
    expect(anchored.length, 'every role="tooltip" must follow a .help-term inside a .has-help element').toBe(tooltips.length);
  });

  it('keeps every <p class="hint"> short — long explanations belong in a ?-icon', () => {
    const paragraphs = [...adminPageHtml.matchAll(/<p\b[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/p>/g)]
      .filter(([, classes]) => (classes ?? '').split(/\s+/).includes('hint'));
    expect(paragraphs.length).toBeGreaterThan(0);
    for (const [, , inner] of paragraphs) {
      const text = (inner ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      expect(text.length, text).toBeLessThanOrEqual(200);
    }
  });

  it('no longer ships the removed first-run checklist', () => {
    expect(adminPageHtml).not.toContain('Ersteinrichtung in dieser Reihenfolge');
    expect(adminPageHtml).not.toContain('id="setup-checklist"');
  });
});

const outage = jsonReply(503, { error: 'Datenbank nicht erreichbar' });
const viewLoads = [
  '/system', '/stats?days=7', '/auth-settings', '/users', '/user-access', '/commands', '/playbooks', '/metrics', '/llm-endpoint', '/models', '/stats?days=30',
];

/** Das ausgelieferte Skript wirklich ausführen — Teilstring- und Syntaxprüfungen sehen keine Laufzeitfehler. */
describe('admin page at runtime', () => {
  it.each([['with the bundled enterprise scripts', true], ['without enterprise scripts, as in the core build', false]])('loads every area after sign-in %s', async (_label, enterprise) => {
    const page = await openAdminPage({ enterprise });
    const loaded = page.calls.filter((call) => call.method === 'GET').map((call) => call.path);
    for (const path of viewLoads) expect(loaded, path).toContain(path);
    expect(page.all('#overview-list .status-chip').map((chip) => chip.textContent)).not.toContain('Lade …');
    expect(page.warnsOnClose()).toBe(false);
  });

  it('switches through all areas and still warns about unsaved changes without enterprise scripts', async () => {
    const page = await openAdminPage({ enterprise: false });
    for (const option of page.all('#admin-navigation option')) {
      await page.open(option.value);
      expect(page.el(option.value).hidden, option.value).toBe(false);
    }
    await page.click('add-command');
    expect(page.warnsOnClose()).toBe(true);
  });

  describe('failed loading never looks like an empty default', () => {
    const catalogs = [
      { view: 'commands-admin', path: '/commands', banner: 'commands-banner', source: 'commands-source', add: 'add-command', save: 'save-commands', rows: '#commands-body tr' },
      { view: 'metrics-admin', path: '/metrics', banner: 'metrics-banner', source: 'metrics-source', add: 'add-metric', save: 'save-metrics', rows: '#metrics-body tr' },
      { view: 'models-admin', path: '/models', banner: 'models-banner', source: 'models-source', add: 'add-model', save: 'save-models', rows: '#models-body tr' },
    ];

    it.each(catalogs)('$path: shows the error and blocks saving until a load succeeded', async ({ view, path, banner, source, add, save, rows }) => {
      const page = await openAdminPage({ enterprise: false, routes: { [`GET ${path}`]: outage } });
      expect(page.banner(banner)).toMatch(/^error: .* konnten nicht geladen werden/);
      expect(page.el(source).textContent).toBe('');
      await page.click(add);
      await page.click(save);
      expect(page.sent('PUT', path)).toEqual([]);

      page.reply({ [`GET ${path}`]: { source: 'custom', commands: [{ name: 'a' }], metrics: [{ id: 'a', name: 'A' }], models: [{ id: 'a', label: 'A' }] } });
      await page.open(view);
      expect(page.banner(banner)).toBe('');
      expect(page.all(rows)).toHaveLength(1);
      page.reply({ [`PUT ${path}`]: { ok: true } });
      await page.click(save);
      expect(page.sent('PUT', path)).toHaveLength(1);
      // Das erneute Laden nach dem Speichern lässt die Bestätigung stehen.
      expect(page.banner(banner)).toMatch(/^ok: Gespeichert/);
    });

    it('/users and /stats report the error instead of "Noch keine …"', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'GET /users': outage, 'GET /stats': outage } });
      expect(page.banner('users-banner')).toMatch(/^error: Benutzerkonten konnten nicht geladen werden/);
      expect(page.el('users-body').textContent).toBe('');
      expect(page.banner('stats-banner')).toBe('error: Statistik konnte nicht geladen werden.');
      expect(page.el('stats-grid').textContent).toBe('');
      expect(page.el('dashboard-stats-body').textContent).toBe('');
      page.reply({ 'GET /users': { users: [] } });
      await page.open('users-admin');
      expect(page.banner('users-banner')).toBe('');
      expect(page.el('users-body').textContent).toBe('Noch keine Benutzerkonten.');
    });

    it.each([['server error', outage], ['HTML answer from a proxy', htmlReply(502)], ['network error', networkError]])('/system reports a %s instead of edition "Core" and an unknown version', async (_label, failure) => {
      const page = await openAdminPage({ enterprise: false, routes: { 'GET /system': failure } });
      expect(page.banner('system-banner')).toMatch(/^error: Version, Edition und Umgebung konnten nicht geladen werden/);
      for (const key of ['version', 'edition', 'environment', 'database', 'started']) expect(page.el(`sys-${key}`).textContent, key).toBe('–');
      page.reply({ 'GET /system': { version: '1.0.0', edition: 'enterprise', environment: 'test', database: 'sqlite' } });
      await page.open('license-admin');
      expect(page.banner('system-banner')).toBe('');
      expect(page.el('sys-edition').textContent).toBe('Enterprise');
    });

    it.each([['server error', outage], ['network error', networkError]])('/license/installations reports a %s instead of an empty list', async (_label, failure) => {
      const installations = [{ id: 'inst-b', environment: 'test' }];
      const page = await openAdminPage({ enterprise: false, routes: { 'GET /license/installations': { installations } } });
      expect(page.all('#license-installations-body tr')).toHaveLength(1);
      page.reply({ 'GET /license/installations': failure });
      await page.open('license-admin');
      expect(page.el('license-installations-box').hidden).toBe(false);
      expect(page.el('license-installations-hint').hidden).toBe(false);
      expect(page.el('license-installations-hint').textContent).toMatch(/^Installationen konnten nicht geladen werden/);
      expect(page.all('#license-installations-body tr')).toHaveLength(0);
      page.reply({ 'GET /license/installations': { installations } });
      await page.open('overview-admin');
      await page.open('license-admin');
      expect(page.el('license-installations-hint').hidden).toBe(true);
      expect(page.all('#license-installations-body tr')).toHaveLength(1);
    });
  });

  describe('sign-in dialogs', () => {
    const oidc = { provider: 'keycloak', issuer: 'https://idp.example.com/realms/a', clientId: 'ovp', scopes: 'openid profile email' };
    const saved = { 'PUT /auth-settings': authSettings() };
    const submit = async (page: Awaited<ReturnType<typeof openAdminPage>>, dialog: string) => {
      page.all(`#${dialog} button[type="submit"]`)[0]!.click();
      await page.settle();
    };

    it('sends only the fields of the opened dialog plus the stored mode', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': authSettings({ mode: 'oidc', oidc }, { stored: { mode: 'oidc', oidc } }) } });
      await page.click('auth-url-edit');
      page.el('auth-public-url').enter('https://neu.example.com');
      await submit(page, 'auth-url-dialog');
      await page.click('auth-mode-edit');
      page.el('auth-mode').value = 'none';
      await submit(page, 'auth-mode-dialog');
      expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'oidc', publicUrl: 'https://neu.example.com' }, { mode: 'none' }]);
    });

    it('saves single sign-on without touching the public URL', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': authSettings({ publicUrl: '' }) } });
      await page.click('oidc-edit');
      page.el('oidc-provider').value = 'keycloak';
      page.el('oidc-issuer').enter(oidc.issuer);
      page.el('oidc-client-id').enter('ovp');
      await submit(page, 'oidc-dialog');
      expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'local', oidc }]);
    });

    it('empties the single sign-on dialog on cancel and after a reset while nothing is configured', async () => {
      const oidc = { provider: 'keycloak', issuer: 'https://idp.example.com', clientId: 'chat', scopes: 'openid' };
      const values = (page: Awaited<ReturnType<typeof openAdminPage>>) => ['oidc-provider', 'oidc-issuer', 'oidc-client-id', 'oidc-scopes'].map((id) => page.el(id).value);
      const empty = ['entra', '', '', 'openid profile email'];
      const page = await openAdminPage({ enterprise: false, hash: '#auth-admin' });
      await page.click('oidc-edit');
      page.el('oidc-provider').value = 'keycloak';
      page.el('oidc-issuer').enter('https://falsch.example.com');
      page.el('oidc-client-id').enter('falsch');
      page.el('oidc-dialog').close();
      await page.settle();
      expect(values(page)).toEqual(empty);

      const configured = await openAdminPage({ enterprise: false, hash: '#auth-admin', routes: { 'GET /auth-settings': authSettings({ oidc }), 'DELETE /auth-settings': authSettings() } });
      expect(values(configured)).toEqual(Object.values(oidc));
      await configured.click('reset-auth');
      expect(values(configured)).toEqual(empty);
    });

    it('never offers the browser address as public URL', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': authSettings({ mode: 'none', publicUrl: '' }) } });
      expect(page.el('auth-public-url').value).toBe('');
      expect(page.el('oidc-redirect').value).toBe('');
    });

    it('refuses to replace the shared-token mode from the environment as a side effect', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': authSettings({ mode: 'token', source: 'env' }) } });
      await page.click('auth-url-edit');
      page.el('auth-public-url').enter('https://chat.example.com');
      await submit(page, 'auth-url-dialog');
      expect(page.banner('auth-url-banner')).toMatch(/^error: .*Shared-Token-Modus/);
      await page.click('auth-mode-edit');
      await submit(page, 'auth-mode-dialog');
      expect(page.banner('auth-mode-banner')).toBe('error: Bitte einen Anmeldemodus auswählen.');
      expect(page.sent('PUT', '/auth-settings')).toEqual([]);
      // Der ausdrückliche Wechsel bleibt möglich.
      page.el('auth-mode').value = 'local';
      await submit(page, 'auth-mode-dialog');
      expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'local' }]);
    });

    it('keeps the dialogs and the licence form locked while the settings could not be loaded', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': jsonReply(500, { error: 'Einstellungen nicht lesbar' }) } });
      for (const id of ['auth-mode', 'auth-url', 'oidc']) {
        await page.click(`${id}-edit`);
        expect(page.el(`${id}-dialog`).open, id).toBe(false);
      }
      expect(page.banner('auth-banner')).toMatch(/^error: Anmelde-Einstellungen konnten nicht geladen werden/);
      page.el('license-token').value = 'payload.signatur';
      await page.click('save-license');
      expect(page.banner('license-banner')).toMatch(/^error: Lizenzstatus noch nicht geladen/);
      expect(page.sent('PUT', '/auth-settings')).toEqual([]);
      page.reply({ 'GET /auth-settings': authSettings() });
      await page.open('auth-admin');
      expect(page.banner('auth-banner')).toBe('');
      expect(page.el('auth-mode-edit').disabled).toBe(false);
    });

    describe('with unreadable stored settings', () => {
      const blocked = authSettings({ mode: 'none', source: 'env', publicUrl: '', blockedReason: 'Anmelde-Einstellungen nicht lesbar — Zugriff gesperrt.' }, { storedUnreadable: true });
      // Der Prozess arbeitet noch mit dem Cache: nichts gesperrt, der gespeicherte Stand ist trotzdem unlesbar.
      const cached = authSettings({ mode: 'oidc', oidc, license: { status: 'valid', kid: 'k', features: ['sso'] } }, { storedUnreadable: true });

      it.each([['blocked', blocked], ['still running on the cached state', cached]])('warns and refuses licence, URL and SSO while %s, until a mode is chosen explicitly', async (_label, settings) => {
        const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': settings } });
        for (const id of ['auth-unreadable', 'license-unreadable']) expect(page.el(id).hidden, id).toBe(false);
        expect(page.el('auth-status-chip').dataset.level).toBe('error');
        const refused = /^error: Die gespeicherten Einstellungen sind nicht lesbar — zuerst unter „Anmeldung“ den Anmeldemodus wählen/;
        for (const id of ['auth-url', 'oidc']) {
          await page.click(`${id}-edit`);
          await submit(page, `${id}-dialog`);
          expect(page.banner(`${id}-banner`), id).toMatch(refused);
          page.all(`#${id}-dialog [data-dialog-cancel]`)[0]!.click();
          await page.settle();
        }
        page.el('license-token').value = 'payload.signatur';
        await page.click('save-license');
        expect(page.banner('license-banner')).toMatch(refused);
        await page.click('remove-license');
        expect(page.banner('license-banner')).toMatch(refused);
        // Auch der Modus-Dialog schreibt nichts, solange niemand gewählt hat.
        await page.click('auth-mode-edit');
        await submit(page, 'auth-mode-dialog');
        expect(page.banner('auth-mode-banner')).toBe('error: Bitte einen Anmeldemodus auswählen.');
        expect(page.sent('PUT', '/auth-settings')).toEqual([]);

        page.el('auth-mode').value = 'local';
        await submit(page, 'auth-mode-dialog');
        expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'local' }]);
        for (const id of ['auth-unreadable', 'license-unreadable']) expect(page.el(id).hidden, id).toBe(true);
        page.el('license-token').value = 'payload.signatur';
        await page.click('save-license');
        expect(page.sent('PUT', '/auth-settings').at(-1)).toEqual({ mode: 'local', license: 'payload.signatur' });
      });

      it('does not claim a Core installation and is resolved by a reset', async () => {
        const page = await openAdminPage({ enterprise: false, routes: { 'GET /auth-settings': blocked, 'DELETE /auth-settings': authSettings({ mode: 'none', source: 'env' }) } });
        expect(page.el('license-status-chip').textContent).toBe('Nicht lesbar');
        expect(page.el('license-summary').textContent).toContain('Lizenzstatus unbekannt');
        await page.click('reset-auth');
        expect(page.el('auth-unreadable').hidden).toBe(true);
        expect(page.el('license-status-chip').textContent).toBe('Core-Edition');
      });
    });

    describe('client secret', () => {
      const state = (clientSecretUnreadable: boolean, extra: Record<string, unknown> = {}) =>
        authSettings({ mode: 'oidc', oidc }, { stored: { mode: 'oidc', oidc: { ...oidc, clientSecretUnreadable }, hasClientSecret: true }, ...extra });

      it('is locked with an explanation without OVP_SECRET_KEY, while the other values can still be saved', async () => {
        const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': authSettings({}, { secretKeyConfigured: false }) } });
        expect(page.el('oidc-client-secret').disabled).toBe(true);
        expect(page.el('oidc-client-secret-state').hidden).toBe(false);
        expect(page.el('oidc-client-secret-state').textContent).toMatch(/^OVP_SECRET_KEY ist nicht gesetzt.*OVP_OIDC_CLIENT_SECRET/);
        page.el('oidc-provider').value = 'keycloak';
        page.el('oidc-issuer').enter(oidc.issuer);
        page.el('oidc-client-id').enter('ovp');
        await page.click('oidc-edit');
        await submit(page, 'oidc-dialog');
        expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'local', oidc }]);
      });

      it('is open without a warning when the key is set and the stored secret is readable', async () => {
        const page = await openAdminPage({ enterprise: false, routes: { 'GET /auth-settings': state(false) } });
        expect(page.el('oidc-client-secret').disabled).toBe(false);
        expect(page.el('oidc-client-secret-state').hidden).toBe(true);
        expect(page.el('oidc-client-secret').placeholder).toMatch(/^gespeichert/);
      });

      it('asks to enter an unreadable secret again', async () => {
        const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'GET /auth-settings': state(true) } });
        expect(page.el('oidc-status-chip').textContent).toBe('Secret nicht lesbar');
        expect(page.el('oidc-client-secret-state').textContent).toContain('das Secret erneut eingeben und speichern');
        expect(page.el('oidc-client-secret').placeholder).toBe('nicht lesbar — erneut eingeben');
        await page.click('oidc-edit');
        page.el('oidc-client-secret').enter('synthetisch');
        await submit(page, 'oidc-dialog');
        expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'oidc', oidc: { ...oidc, clientSecret: 'synthetisch' } }]);
      });

      it('points to the original key when the secret is unreadable because OVP_SECRET_KEY is missing', async () => {
        const page = await openAdminPage({ enterprise: false, routes: { 'GET /auth-settings': state(true, { secretKeyConfigured: false }) } });
        expect(page.el('oidc-client-secret').disabled).toBe(true);
        expect(page.el('oidc-client-secret-state').textContent).toMatch(/weil OVP_SECRET_KEY nicht gesetzt ist — den ursprünglichen Schlüssel wieder setzen/);
        expect(page.el('oidc-client-secret-state').textContent).not.toMatch(/erneut eingeben/);
      });

      it('shows the rejection of a new secret in the dialog', async () => {
        const error = 'OVP_SECRET_KEY ist nicht gesetzt — alternativ OVP_OIDC_CLIENT_SECRET setzen.';
        const page = await openAdminPage({ enterprise: false, routes: { 'GET /auth-settings': state(false), 'PUT /auth-settings': jsonReply(400, { error, code: 'secret_key_missing' }) } });
        await page.click('oidc-edit');
        page.el('oidc-client-secret').enter('synthetisch');
        await submit(page, 'oidc-dialog');
        expect(page.el('oidc-dialog').open).toBe(true);
        expect(page.banner('oidc-banner')).toBe(`error: ${error}`);
      });
    });

    it('keeps the last known settings when a reset fails', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { ...saved, 'DELETE /auth-settings': outage } });
      await page.click('reset-auth');
      expect(page.banner('auth-banner')).toBe('error: Wiederherstellen fehlgeschlagen');
      await page.click('auth-url-edit');
      await submit(page, 'auth-url-dialog');
      expect(page.sent('PUT', '/auth-settings')).toEqual([{ mode: 'local', publicUrl: 'https://chat.example.com' }]);
    });
  });

  it('warns about an unreadable LLM override and keeps the reset available, also while the cached endpoint still works', async () => {
    const endpoint = (blockedReason: string | null) => ({
      effective: { baseUrl: 'http://llm.example/v1', source: 'env', apiKeyHint: 'abcd', blockedReason }, stored: { baseUrl: null, updatedAt: null }, storedUnreadable: true,
      env: { baseUrl: 'http://llm.example/v1', apiKeyHint: 'abcd' }, defaultModel: 'm', modelAllowlist: null, timeoutMs: 60000, maxRetries: 0, canOverride: true, secretKeyConfigured: true,
    });
    const page = await openAdminPage({ enterprise: false, routes: { 'GET /llm-endpoint': endpoint('LLM-Einstellungen nicht lesbar.') } });
    expect(page.banner('llm-banner')).toMatch(/^error: Die gespeicherte Überschreibung ist nicht lesbar\. LLM-Aufrufe sind gesperrt.*Auf Env zurücksetzen/);
    expect(page.el('llm-reset').hidden).toBe(false);
    page.reply({ 'GET /llm-endpoint': endpoint(null) });
    await page.open('models-admin');
    expect(page.banner('llm-banner')).toMatch(/^error: Die gespeicherte Überschreibung ist nicht lesbar\. Bis zum Neustart/);
  });

  it('sends only the changed grants, so a stale table cannot restore revoked ones', async () => {
    const id = 'a'.repeat(64);
    const page = await openAdminPage({
      enterprise: false,
      routes: { 'GET /user-access': { storeAvailable: true, users: [{ id, provider: 'local', subject: 'x', displayName: 'X', ai: false, tableauApi: true, serverData: true, admin: true }] }, [`PUT /user-access/${id}`]: { ok: true } },
    });
    const toggle = (label: string) => page.all(`#user-access-body [aria-label="${label} für X"]`)[0]!.click();
    const save = async () => { page.all('#user-access-body button')[0]!.click(); await page.settle(); };
    toggle('AI-Chat');
    await save();
    toggle('Admin');
    toggle('Serverdaten');
    await save();
    await save();
    expect(page.sent('PUT', `/user-access/${id}`)).toEqual([{ ai: true }, { serverData: false, admin: false }]);
    expect(page.banner('user-access-banner')).toBe('info: Keine Änderungen.');
  });

  it('keeps unsaved access switches when the table is reloaded and warns before closing', async () => {
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
    const users = (extra: object = {}) => ({ storeAvailable: true, users: [
      { id: a, provider: 'local', subject: 'x', displayName: 'X', ai: true, tableauApi: true, serverData: true },
      { id: b, provider: 'local', subject: 'y', displayName: 'Y', ai: true, tableauApi: true, serverData: true, ...extra },
    ] });
    let finish: (() => void) | undefined;
    const page = await openAdminPage({
      enterprise: false,
      hash: '#users-admin',
      routes: {
        'GET /user-access': users(),
        'GET /users': { users: [{ username: 'x' }] },
        'PUT /users/x/disabled': { ok: true },
        [`PUT /user-access/${b}`]: () => new Promise((resolve) => { finish = () => resolve({ ok: true }); }),
      },
    });
    const toggle = (label: string) => page.all(`#user-access-body [aria-label="${label}"]`)[0]!;
    expect(page.warnsOnClose()).toBe(false);
    toggle('Serverdaten für X').click();
    toggle('Serverdaten für Y').click();
    expect(page.warnsOnClose()).toBe(true);
    const statuses = () => page.all('#user-access-body .user-access-status').map((cell) => cell.textContent);
    expect(statuses()).toEqual(['freigegebennicht gespeichert', 'freigegebennicht gespeichert']);
    // Neu geladen durch Bereichswechsel und durch eine Aktion an einem Konto — andere Werte kommen trotzdem an.
    page.reply({ 'GET /user-access': users({ ai: false }) });
    await page.open('overview-admin');
    await page.open('users-admin');
    page.all('#users-body button').filter((button) => button.getAttribute('aria-label')?.startsWith('Sperren'))[0]!.click();
    await page.settle();
    expect([toggle('Serverdaten für X').checked, toggle('Serverdaten für Y').checked, toggle('AI-Chat für Y').checked]).toEqual([false, false, false]);
    // Gespeichert, während die Tabelle neu gezeichnet wird: danach gilt die Zeile als gespeichert.
    page.all('#user-access-body button')[1]!.click();
    await page.settle();
    await page.open('overview-admin');
    finish!();
    await page.settle();
    expect(page.sent('PUT', `/user-access/${b}`)).toEqual([{ serverData: false }]);
    expect(statuses()).toEqual(['freigegebennicht gespeichert', 'freigegeben']);
    toggle('Serverdaten für X').click();
    expect(statuses()).toEqual(['freigegeben', 'freigegeben']);
    expect(page.warnsOnClose()).toBe(false);
  });

  it('discards unsaved input when someone else signs in after the session expired, and keeps it for the same admin', async () => {
    const id = 'c'.repeat(64);
    for (const [name, reloads] of [['anna', 0], ['bernd', 1]] as const) {
      const page = await openAdminPage({
        enterprise: false,
        routes: {
          'GET /me': { role: 'delegated', name: 'anna', provider: 'local' },
          'GET /user-access': { storeAvailable: true, users: [{ id, provider: 'local', subject: 'x', displayName: 'X', ai: true }] },
          'PUT /commands': jsonReply(401, { error: 'unauthorized' }),
        },
      });
      const admin = () => page.all('#user-access-body [aria-label="Admin für X"]')[0]!;
      admin().click();
      await page.click('save-commands');
      expect(page.el('gate').style.display).toBe('block');
      page.reply({ 'GET /me': { role: 'delegated', name, provider: 'local' } });
      page.el('token-input').value = 'test-token-2';
      const loads = page.sent('GET', '/user-access').length;
      await page.click('token-submit');
      expect(page.reloads, name).toBe(reloads);
      expect(page.sent('GET', '/user-access').length - loads, name).toBe(reloads ? 0 : 1);
      if (!reloads) expect(admin().checked).toBe(true);
    }
  });

  it('removes the access table when it is unclear who signed in, instead of leaving old switches to be saved', async () => {
    const page = await openAdminPage({
      enterprise: false,
      routes: { 'GET /user-access': { storeAvailable: true, users: [{ id: 'd'.repeat(64), provider: 'local', subject: 'x', displayName: 'X', ai: true }] }, 'PUT /commands': jsonReply(401, { error: 'unauthorized' }) },
    });
    page.all('#user-access-body [aria-label="Admin für X"]')[0]!.click();
    await page.click('save-commands');
    page.reply({ 'GET /me': outage, 'GET /user-access': outage });
    page.el('token-input').value = 'test-token-2';
    await page.click('token-submit');
    expect(page.all('#user-access-body tr')).toHaveLength(0);
    expect(page.banner('user-access-banner')).toBe('error: Datenbank nicht erreichbar');
  });

  it('sends the same change again when saving grants failed', async () => {
    const id = 'b'.repeat(64);
    const page = await openAdminPage({
      enterprise: false,
      routes: { 'GET /user-access': { storeAvailable: true, users: [{ id, provider: 'local', subject: 'x', displayName: 'X', ai: true, tableauApi: true }] }, [`PUT /user-access/${id}`]: outage },
    });
    page.all('#user-access-body [aria-label="AI-Chat für X"]')[0]!.click();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      page.all('#user-access-body button')[0]!.click();
      await page.settle();
      expect(page.banner('user-access-banner')).toBe('error: Datenbank nicht erreichbar');
    }
    expect(page.sent('PUT', `/user-access/${id}`)).toEqual([{ ai: false }, { ai: false }]);
  });

  describe('unsaved changes', () => {
    it('keeps slash commands, models and the LLM form when switching areas, and warns before closing', async () => {
      const page = await openAdminPage({ enterprise: false });
      await page.open('commands-admin');
      await page.click('add-command');
      await page.open('models-admin');
      expect(page.warnsOnClose()).toBe(true);
      page.all('#commands-body tr')[1]!.remove();
      expect(page.warnsOnClose()).toBe(false);
      page.all('#models-body input')[1]!.enter('Neuer Name');
      expect(page.warnsOnClose()).toBe(true);
      await page.open('overview-admin');
      await page.open('models-admin');
      expect(page.all('#models-body input')[1]!.value).toBe('Neuer Name');
      page.all('#models-body input')[1]!.enter('Modell A');
      page.el('llm-form-url').enter('http://neu.example/v1');
      expect(page.warnsOnClose()).toBe(true);
      await page.open('commands-admin');
      await page.open('models-admin');
      expect(page.el('llm-form-url').value).toBe('http://neu.example/v1');
      page.el('llm-form-url').enter('http://llm.example/v1');
      expect(page.warnsOnClose()).toBe(false);
    });

    it('keeps an added command row across a visit to another area and reloads once nothing is unsaved', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'PUT /commands': { ok: true } } });
      await page.open('commands-admin');
      await page.click('add-command');
      await page.open('usage-admin');
      await page.open('commands-admin');
      expect(page.all('#commands-body tr')).toHaveLength(2);
      await page.click('save-commands');
      expect(page.sent('PUT', '/commands')).toHaveLength(1);
      const loads = page.sent('GET', '/commands').length;
      await page.open('usage-admin');
      await page.open('commands-admin');
      expect(page.sent('GET', '/commands')).toHaveLength(loads + 1);
    });

    it('discards everything on an explicit logout, so the next admin on the same tab neither sees nor sends a typed API key', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'POST /logout': { ok: true } } });
      await page.open('models-admin');
      page.el('llm-form-key').enter('sk-von-admin-a');
      page.confirmAnswer = false;
      await page.click('logout');
      expect(page.confirms).toEqual(['Ungespeicherte Änderungen verwerfen und abmelden?']);
      expect([page.reloads, page.sent('POST', '/logout').length]).toEqual([0, 0]);

      page.confirmAnswer = true;
      await page.click('logout');
      expect([page.reloads, page.sent('POST', '/logout').length]).toEqual([1, 1]);
      // Die Rückfrage kam schon — der Browser darf das Neuladen nicht noch einmal aufhalten.
      expect(page.warnsOnClose()).toBe(false);
    });

    it('logs out without a question when nothing is unsaved', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'POST /logout': { ok: true } } });
      await page.click('logout');
      expect(page.confirms).toEqual([]);
      expect(page.reloads).toBe(1);
    });

    /** Antwort zurückhalten, bis `release()` gerufen wird. */
    const held = (answer: object) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return { reply: async () => { await gate; return answer; }, release: () => release() };
    };

    it('keeps input typed while the area is still reloading', async () => {
      const page = await openAdminPage({ enterprise: false });
      const commands = held({ source: 'custom', commands: [{ name: 'vergleich', description: 'Vergleich', template: 'Neu vom Server' }] });
      const models = held({ source: 'custom', models: [{ id: 'modell-a', label: 'Modell A' }] });
      const metrics = held({ source: 'custom', metrics: [{ id: 'umsatz', name: 'Umsatz', synonyms: [], definition: 'Netto' }] });
      const llm = held({
        effective: { baseUrl: 'http://neu.example/v1', source: 'env', apiKeyHint: 'abcd', blockedReason: null }, stored: null,
        env: { baseUrl: 'http://neu.example/v1', apiKeyHint: 'abcd' }, defaultModel: 'm', modelAllowlist: null, timeoutMs: 60000, maxRetries: 0, canOverride: true, secretKeyConfigured: true,
      });
      page.reply({ 'GET /commands': commands.reply, 'GET /models': models.reply, 'GET /metrics': metrics.reply, 'GET /llm-endpoint': llm.reply });
      for (const view of ['commands-admin', 'models-admin', 'metrics-admin']) await page.open(view);
      page.all('#commands-body textarea')[0]!.enter('Getippt');
      page.all('#models-body input')[1]!.enter('Mein Modell');
      page.el('llm-form-key').enter('geheimer-schluessel');
      page.all('#metrics-body button').filter((button) => button.getAttribute('aria-label') === 'Kennzahl entfernen')[0]!.click();
      for (const pending of [commands, models, metrics, llm]) pending.release();
      await page.settle();
      expect(page.all('#commands-body textarea')[0]!.value).toBe('Getippt');
      expect(page.all('#models-body input')[1]!.value).toBe('Mein Modell');
      expect(page.el('llm-form-key').value).toBe('geheimer-schluessel');
      expect(page.el('llm-base-url').textContent).toBe('http://neu.example/v1');
      expect(page.all('#metrics-body tr')).toHaveLength(0);
      expect(page.warnsOnClose()).toBe(true);
    });

    const llmSettings = (baseUrl: string) => ({
      effective: { baseUrl, source: 'admin', apiKeyHint: 'abcd', blockedReason: null }, stored: null,
      env: { baseUrl, apiKeyHint: 'abcd' }, defaultModel: 'm', modelAllowlist: null, timeoutMs: 60000, maxRetries: 0, canOverride: true, secretKeyConfigured: true,
    });

    it('still fills in the current LLM address when only the key was typed during the load', async () => {
      const page = await openAdminPage({ enterprise: false });
      const reload = held(llmSettings('http://neu.example/v1'));
      page.reply({ 'GET /llm-endpoint': reload.reply });
      await page.open('models-admin');
      page.el('llm-form-key').enter('k1');
      reload.release();
      await page.settle();
      expect([page.el('llm-form-url').value, page.el('llm-form-key').value]).toEqual(['http://neu.example/v1', 'k1']);

      const first = held(llmSettings('http://neu.example/v1'));
      const early = await openAdminPage({ enterprise: false, routes: { 'GET /llm-endpoint': first.reply } });
      early.el('llm-form-key').enter('k1');
      first.release();
      await early.settle();
      expect([early.el('llm-form-url').value, early.el('llm-form-key').value]).toEqual(['http://neu.example/v1', 'k1']);
    });

    it('keeps an API key corrected while the previous one was being saved', async () => {
      const page = await openAdminPage({ enterprise: false });
      const saving = held({ ok: true });
      page.reply({ 'PUT /llm-endpoint': saving.reply });
      page.el('llm-form-key').enter('k1');
      page.el('llm-save').click();
      page.el('llm-form-key').enter('k2');
      saving.release();
      await page.settle();
      expect(page.el('llm-form-key').value).toBe('k2');
      expect(page.banner('llm-banner')).toBe('info: Gespeichert. Spätere Eingaben sind noch nicht gespeichert.');
      expect(page.warnsOnClose()).toBe(true);
      await page.click('llm-save');
      expect(page.el('llm-form-key').value).toBe('');
      expect(page.banner('llm-banner')).toMatch(/^ok: Gespeichert/);
      expect(page.sent('PUT', '/llm-endpoint')).toEqual([{ baseUrl: 'http://llm.example/v1', apiKey: 'k1' }, { baseUrl: 'http://llm.example/v1', apiKey: 'k2' }]);
    });

    it('takes over the server state when nothing was typed meanwhile, also after a reset', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'DELETE /commands': { ok: true } } });
      page.reply({ 'GET /commands': { source: 'default', commands: [{ name: 'standard', description: 'S', template: 'T' }] } });
      page.all('#commands-body textarea')[0]!.enter('Verworfen');
      await page.click('reset-commands');
      expect(page.all('#commands-body input')[0]!.value).toBe('standard');
      expect(page.warnsOnClose()).toBe(false);
    });

    it('keeps what was typed into a sign-in dialog or the licence field while the settings are still loading', async () => {
      const page = await openAdminPage({ enterprise: false });
      const settings = held(authSettings({ publicUrl: 'https://neu.example.com' }));
      page.reply({ 'GET /auth-settings': settings.reply });
      await page.open('auth-admin');
      await page.click('auth-url-edit');
      page.el('auth-public-url').enter('https://getippt.example.com');
      page.el('license-token').enter('lizenz-schluessel');
      settings.release();
      await page.settle();
      expect(page.el('auth-public-url').value).toBe('https://getippt.example.com');
      expect(page.el('license-token').value).toBe('lizenz-schluessel');
      page.el('auth-url-dialog').close();
      await page.settle();
      expect(page.el('auth-public-url').value).toBe('https://neu.example.com');
    });

    it('keeps a metric change made while saving and says that it is not saved yet', async () => {
      const page = await openAdminPage({ enterprise: false });
      const saving = held({ ok: true });
      page.reply({ 'PUT /metrics': saving.reply });
      const remove = () => page.all('#metrics-body button').filter((button) => button.getAttribute('aria-label') === 'Kennzahl entfernen')[0]!.click();
      page.el('save-metrics').click();
      remove();
      saving.release();
      await page.settle();
      expect(page.banner('metrics-banner')).toBe('info: Gespeichert. Spätere Änderungen sind noch nicht gespeichert.');
      expect(page.all('#metrics-body tr')).toHaveLength(0);
      expect(page.warnsOnClose()).toBe(true);
      await page.click('save-metrics');
      expect(page.sent('PUT', '/metrics').at(-1)).toEqual([]);
    });

    it('saves an open metric dialog to its own metric when the list was reloaded meanwhile', async () => {
      const metric = (id: string) => ({ id, name: id, synonyms: [], definition: 'Netto' });
      const page = await openAdminPage({ enterprise: false, routes: { 'GET /metrics': { source: 'custom', metrics: [metric('umsatz'), metric('marge')] }, 'PUT /metrics': { ok: true } } });
      const list = held({ source: 'custom', metrics: [metric('neu'), metric('umsatz'), metric('marge')] });
      page.reply({ 'GET /metrics': list.reply });
      await page.open('metrics-admin');
      page.all('#metrics-body button').filter((button) => button.textContent === 'Bearbeiten')[1]!.click();
      list.release();
      await page.settle();
      page.el('metric-definition').enter('Brutto');
      page.el('metric-form').dispatch('submit');
      await page.click('save-metrics');
      expect((page.sent('PUT', '/metrics')[0] as { id: string; definition: string }[]).map((m) => [m.id, m.definition])).toEqual([['neu', 'Netto'], ['umsatz', 'Netto'], ['marge', 'Brutto']]);
    });

    it('warns about unsaved metrics', async () => {
      const page = await openAdminPage({ enterprise: false });
      page.all('#metrics-body button')[1]!.click();
      expect(page.warnsOnClose()).toBe(true);
    });
  });

  describe('network and proxy failures on writing', () => {
    it.each([['network error', networkError], ['HTML answer from a proxy', htmlReply(502)]])('reports a %s for every catalogue', async (_label, failure) => {
      const page = await openAdminPage({
        enterprise: false,
        routes: Object.fromEntries(['commands', 'metrics', 'models'].flatMap((name) => [[`PUT /${name}`, failure], [`DELETE /${name}`, failure]])),
      });
      for (const name of ['commands', 'metrics', 'models']) {
        await page.click(`save-${name}`);
        expect(page.banner(`${name}-banner`), name).toBe('error: Speichern fehlgeschlagen.');
        await page.click(`reset-${name}`);
        expect(page.banner(`${name}-banner`), name).toBe('error: Wiederherstellen fehlgeschlagen.');
      }
    });

    it('reports it for the LLM reset, the model lookup and both downloads', async () => {
      const page = await openAdminPage({
        enterprise: false,
        routes: { 'DELETE /llm-endpoint': networkError, 'GET /upstream-models': networkError, 'GET /trex': networkError, 'GET /license/activation-request': networkError },
      });
      await page.click('llm-reset');
      expect(page.banner('llm-banner')).toBe('error: Zurücksetzen fehlgeschlagen.');
      await page.click('lookup-models');
      expect(page.banner('models-banner')).toBe('error: Lookup fehlgeschlagen.');
      await page.click('trex-download');
      expect(page.banner('trex-banner')).toBe('error: Download fehlgeschlagen.');
      await page.click('activation-request-download');
      expect(page.banner('license-banner')).toBe('error: Anfrage fehlgeschlagen');
    });
  });

  describe('single sign-on at the gate', () => {
    const oidc = { mode: 'oidc', authorizationEndpoint: 'https://idp.example.com/authorize', redirectUri: 'https://chat.example.com/auth/callback' };
    const gate = (config: Record<string, unknown>) => openAdminPage({ enterprise: false, routes: { 'GET /me': jsonReply(401, {}), 'GET /api/auth/config': config } });

    it('is offered in the regular case', async () => {
      expect((await gate(oidc)).el('gate-sso').hidden).toBe(false);
    });

    it('is not offered when it only serves the own facts, because it always ended in "Nicht autorisiert"', async () => {
      const page = await gate({ ...oidc, restrictedReason: 'Enterprise-Lizenz abgelaufen — Single Sign-On ist deaktiviert.' });
      expect(page.el('gate-sso').hidden).toBe(true);
    });

    it('names the licence as the reason when the gate shows no other message', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'POST /logout': { ok: true }, 'GET /me': jsonReply(401, {}), 'GET /api/auth/config': { ...oidc, restrictedReason: 'Enterprise-Lizenz abgelaufen — Single Sign-On ist deaktiviert.' } }, signedIn: false });
      expect(page.banner('gate-error')).toBe('info: Enterprise-Lizenz abgelaufen — Single Sign-On ist deaktiviert. Hier bitte mit dem Admin-Zugang anmelden.');
    });
  });

  describe('open dialogs', () => {
    it('closes them when the session expires, so the sign-in form is reachable', async () => {
      const page = await openAdminPage({ enterprise: false, routes: { 'PUT /auth-settings': jsonReply(401, { error: 'unauthorized' }) } });
      await page.click('auth-url-edit');
      expect(page.el('auth-url-dialog').open).toBe(true);
      page.all('#auth-url-dialog button[type="submit"]')[0]!.click();
      await page.settle();
      expect(page.el('gate').style.display).toBe('block');
      expect(page.all('dialog[open]')).toHaveLength(0);
    });

    it('closes them when a link inside leads to another area', async () => {
      const page = await openAdminPage({ enterprise: false, hash: '#auth-admin' });
      await page.click('auth-mode-edit');
      page.all('#oidc-license-hint a')[0]!.click();
      await page.settle();
      expect(page.el('auth-mode-dialog').open).toBe(false);
      expect(page.el('license-admin').hidden).toBe(false);
    });
  });

  it('rejects half-filled verified questions of a metric instead of dropping them', async () => {
    const page = await openAdminPage({ enterprise: false });
    page.all('#metrics-body button')[0]!.click();
    await page.click('metric-add-question');
    await page.click('metric-add-question');
    const question = page.all('#metric-questions input')[1]!;
    question.enter('Wie hoch ist der Umsatz?');
    await page.click('metric-dialog-save');
    expect(page.el('metric-dialog').open).toBe(true);
    expect(page.banner('metric-dialog-banner')).toMatch(/^error: Geprüfte Fragen brauchen Frage und Antwortlogik/);
    page.all('#metric-questions textarea')[1]!.enter('Nettoumsatz nennen.');
    await page.click('metric-dialog-save');
    expect(page.el('metric-dialog').open).toBe(false);
    page.reply({ 'PUT /metrics': { ok: true } });
    await page.click('save-metrics');
    // Ganz leere Zeilen fallen weiterhin weg.
    expect(page.sent('PUT', '/metrics')).toMatchObject([[{ id: 'umsatz', verifiedQuestions: [{ question: 'Wie hoch ist der Umsatz?', answerGuidance: 'Nettoumsatz nennen.' }] }]]);
  });

  it('makes explanations in table headers and legends reachable by keyboard and screen reader', async () => {
    const page = await openAdminPage({ enterprise: false });
    const terms = page.all('.help-term').filter((term) => term.parentElement!.tagName !== 'LABEL');
    expect(terms.length).toBeGreaterThan(0);
    for (const term of terms) {
      expect(term.getAttribute('tabindex'), term.textContent).toBe('0');
      expect(term.getAttribute('role')).toBe('button');
      expect(page.el(term.getAttribute('aria-describedby')!).getAttribute('role')).toBe('tooltip');
    }
    const admin = page.el('help-access-admin').parentElement!;
    const term = admin.children[0]!;
    for (const key of ['Enter', ' ']) {
      expect(term.dispatch('keydown', { key }).defaultPrevented).toBe(true);
      expect(admin.getAttribute('aria-expanded')).toBe('true');
      term.dispatch('keydown', { key: 'Escape' });
      expect(admin.getAttribute('aria-expanded')).toBe('false');
    }
  });
});
