import { zValidator } from '@hono/zod-validator';
import { chatRequestSchema, LOOKUP_METRIC_TOOL, renderMetricCatalogForPrompt, toolDefinitions, type ModelOption } from '@openvizpilot/shared';
import type { AuthVariables } from '@openvizpilot/ee/server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import OpenAI from 'openai';
import type { AppConfig } from '../env';
import { checkScope, extractLatestUserMessage, SCOPE_REFUSAL_MESSAGE } from '../llm/scope-guard';
import { pipeChatStream } from '../llm/stream';
import { pseudonymizeUser } from '../usage-pseudonym';
import type { Logger } from '../logger';

/** Sichtbarer Hinweis, wenn "Gesamte Umgebung" serverseitig auf das geöffnete Dashboard zurückgestuft wird. */
export const ESTATE_DOWNGRADE_MESSAGES = {
  tableau_unavailable: '_Umgebungsweite Untersuchung ist gerade nicht verfügbar: Tableau Server ist für diese Anfrage nicht erreichbar (Integration aus, Site nicht zugeordnet, Anmeldung abgelaufen oder Username-Claim fehlt). Ich untersuche nur dieses Dashboard._',
  tableau_api_access: '_Umgebungsweite Untersuchung ist für dich nicht freigegeben (Tableau-API). Ich untersuche nur dieses Dashboard._',
  server_data_access: '_Umgebungsweite Untersuchung ist für dich nicht freigegeben. Ich untersuche nur dieses Dashboard._',
  server_data_license: '_Umgebungsweite Untersuchung ist nicht freigegeben. Ich untersuche nur dieses Dashboard._',
} as const;
import {
  extractFactsInBackground,
  personalizationPromptSection,
  type EeFeature,
  type PersonalizationStore,
  type McpService,
  MCP_PROMPT_SECTION,
  type TableauService,
  TABLEAU_SEARCH_TOOL,
  TABLEAU_PROMPT_SECTION,
  TABLEAU_METADATA_TOOLS,
  TABLEAU_METADATA_PROMPT_SECTION,
  TABLEAU_VIEW_DATA_TOOL,
  TABLEAU_VIEW_DATA_PROMPT_SECTION,
  TABLEAU_DATASOURCE_SEARCH_TOOL,
  TABLEAU_DATASOURCE_FIELDS_TOOL,
  TABLEAU_DATASOURCE_QUERY_TOOL,
  TABLEAU_DATASOURCE_PROMPT_SECTION,
  TABLEAU_DATASOURCE_QUERY_PROMPT_SECTION,
  INVESTIGATE_ESTATE_PROMPT_SECTION,
  INVESTIGATE_ESTATE_DOWNGRADE_NOTICE,
  WATCH_PROPOSE_TOOL,
  WATCH_PROMPT_SECTION,
} from '@openvizpilot/ee/server';
import type { MemoryStore } from '../memory/store';
import { buildSystemPrompt, INVESTIGATE_PROMPT_SECTION, PROVENANCE_PROMPT_SECTION } from '../system-prompt';

const HEARTBEAT_MS = 15_000;

/** Höchstens so viele automatische Fortsetzungen einer am Ausgabelimit abgeschnittenen Antwort. */
export const MAX_CONTINUATIONS = 3;

/** Bitte an das Modell, eine am Ausgabelimit abgeschnittene Antwort nahtlos fortzusetzen. */
export const CONTINUE_AFTER_LENGTH_PROMPT =
  'Deine vorige Antwort wurde am Ausgabelimit abgeschnitten. Setze sie exakt an der Abbruchstelle fort — ohne Wiederholung, ohne Einleitung, im selben Format und in derselben Sprache.';

/**
 * Upstream-Fehlertexte gehen NIE wörtlich an den Browser (CWE-209: sie können
 * interne Routing-/Deployment-Details des LiteLLM-Proxys enthalten) — der
 * Client bekommt eine klassifizierte, generische Meldung.
 */
export function classifyUpstreamError(status: number | undefined, raw: string): string {
  if (status === 401 || status === 403) {
    return 'Authentifizierung am LLM-Proxy fehlgeschlagen — Server-Konfiguration prüfen.';
  }
  if (status === 429 || /rate.?limit|quota|overloaded/i.test(raw)) {
    return 'Rate-Limit beim LLM-Provider erreicht — bitte kurz warten und erneut versuchen.';
  }
  if (/context.?window|maximum context|too many tokens/i.test(raw)) {
    return 'Anfrage zu groß für das Kontextfenster des Modells — Frage kürzen oder neu beginnen.';
  }
  if (status !== undefined && status >= 500) {
    return `LLM-Provider derzeit nicht erreichbar (Status ${status}).`;
  }
  return status !== undefined
    ? `LLM-Anfrage fehlgeschlagen (Status ${status}).`
    : 'LLM-Anfrage fehlgeschlagen — bitte erneut versuchen.';
}

/**
 * Löst das zu verwendende Modell auf — exportiert für Tests.
 *
 * Der Admin-Katalog ist maßgeblich für BEIDE Pfade: explizite Modellwahl
 * (nur Katalog-IDs erlaubt) und den Default-Pfad (schließt der Katalog das
 * konfigurierte OVP_DEFAULT_MODEL aus, gilt sein ERSTER Eintrag als effektives
 * Standard-Modell — identisch zur Anzeige in GET /api/models). Konnte der
 * Katalog nicht gelesen werden (DB-Fehler), gilt FAIL-CLOSED: erlaubt sind
 * nur Env-Allowlist bzw. das Default-Modell — nie "alles".
 */
export function resolveModel(input: {
  defaultModel: string;
  envAllowlist: string[] | null;
  catalog: ModelOption[] | null;
  catalogFailed: boolean;
  requested?: string;
}): { ok: true; model: string } | { ok: false } {
  const { defaultModel, envAllowlist, catalog, catalogFailed, requested } = input;
  if (catalog) {
    const ids = catalog.map((m) => m.id);
    if (requested) {
      return ids.includes(requested) ? { ok: true, model: requested } : { ok: false };
    }
    return { ok: true, model: ids.includes(defaultModel) ? defaultModel : ids[0]! };
  }
  if (!requested) return { ok: true, model: defaultModel };
  const allowlist = catalogFailed ? (envAllowlist ?? [defaultModel]) : envAllowlist;
  if (allowlist && !allowlist.includes(requested)) return { ok: false };
  return { ok: true, model: requested };
}

/** Effektives Default-Modell zum Katalog — gleiche Regel wie resolveModel. */
export function effectiveDefaultModel(defaultModel: string, catalog: ModelOption[] | null): string {
  if (!catalog || catalog.some((m) => m.id === defaultModel)) return defaultModel;
  return catalog[0]!.id;
}

export function createChatRoute(
  config: AppConfig,
  logger: Logger,
  client: OpenAI,
  memoryStore: MemoryStore | null,
  /** Speicher der Personalisierung (ee/) — null, wenn keine Datenbank konfiguriert ist. */
  personalizationStore: PersonalizationStore | null,
  /** Lizenzprüfung: das User-Memory ist eine Enterprise-Funktion (ee/personalization.ts). */
  hasEeFeature: (feature: EeFeature) => Promise<boolean>,
  mcp: McpService | null = null,
  tableau: TableauService | null = null,
  /** Meldet eine Fakten-Extraktion an, damit der Shutdown auf sie wartet (app.ts). */
  trackExtraction: (task: Promise<void>) => void = () => undefined,
): Hono<AuthVariables> {
  const app = new Hono<AuthVariables>();

  // Salt einmal pro Prozess laden (DB-Singleton, unveränderlich); bei Fehler
  // beim nächsten Turn erneut versuchen.
  let saltPromise: Promise<string> | null = null;
  const usageSalt = (): Promise<string> => {
    if (!memoryStore) return Promise.reject(new Error('no store'));
    saltPromise ??= memoryStore.getUsageSalt().catch((err: unknown) => {
      saltPromise = null;
      throw err;
    });
    return saltPromise;
  };

  app.post(
    '/',
    zValidator('json', chatRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json({ error: 'Ungültiger Request', details: result.error.issues }, 400);
      }
      return undefined;
    }),
    async (c) => {
      const parsedReq = c.req.valid('json');
      // OIDC-Modus: die vom IdP verifizierte Nutzer-ID ersetzt die
      // client-asserted Tableau-ID (Memory, Präferenzen, Statistik).
      const authUser = c.get('authUser');
      const oidcUser = c.get('oidcUser');
      const req = authUser ? { ...parsedReq, userId: authUser } : parsedReq;
      // Ohne Lizenz mit "memory" wird nichts gelesen und später nichts extrahiert — der Chat läuft
      // unverändert, nur ohne Personalisierung. Die Löschmarke gilt ab hier, vor allen
      // Modellaufrufen: Löscht die Person (oder der Admin ihr Konto) während der Antwort, schreibt
      // die Extraktion am Ende nichts mehr. Marke nicht lesbar = keine Extraktion.
      const memoryLicensed = personalizationStore !== null && req.userId ? await hasEeFeature('memory') : false;
      let memoryDeletionEpoch: number | null = null;
      if (personalizationStore && req.userId && memoryLicensed) {
        try {
          memoryDeletionEpoch = await personalizationStore.deletionEpoch(req.userId);
        } catch (err) {
          logger.warn('memory epoch read failed', { name: err instanceof Error ? err.name : 'unknown' });
        }
      }
      // Untersuchungsmodus (W3): steuert nur den zusätzlichen Prompt-Abschnitt
      // unten — das Rundenbudget verwaltet ausschließlich die Extension.
      const requestedMode = req.mode ?? 'ask';
      let tableauServerEnabled = false;
      if (tableau && c.get('userAccess')?.tableauApi) {
        try {
          tableauServerEnabled = await tableau.available(oidcUser, req.registrationKey ?? req.dashboardKey);
        } catch {
          tableauServerEnabled = false;
        }
      }
      // Serverseitiger Datenzugriff (W5): zusätzlich zur Tableau-Server-Freigabe nötig sind
      // die separate Freigabe „Serverdaten" der Person UND das Lizenz-Feature `serverData`
      // (die Site selbst prüft der Server bei der eigentlichen Abfrage). Ohne beides sieht
      // das Modell das Tool nicht — kein Hinweis auf eine ggf. nicht lizenzierte Funktion.
      const serverDataEnabled = tableauServerEnabled
        && Boolean(c.get('userAccess')?.serverData)
        && (await hasEeFeature('serverData'));
      // Watch (W6): Regel-Vorschlag im Chat braucht zusätzlich das Lizenz-Feature `watch` —
      // dieselbe Gate wie serverDataEnabled plus diese eine zusätzliche Prüfung.
      const watchEnabled = serverDataEnabled && (await hasEeFeature('watch'));
      // Umgebungsweite Untersuchung (W7, Cross-Dashboard): braucht denselben Serverdaten-Zugriff
      // wie tableau_view_data (Lizenz `serverData` + Freigabe der Person). Ohne beides wird der
      // Modus serverseitig sauber auf 'investigate' zurückgestuft — es gibt kein eigenes SSE-Event
      // dafür (siehe sse-protocol.ts), also hängt der Hinweis stattdessen im System-Prompt und
      // erscheint als normaler Text am Anfang der Modellantwort.
      const estateDowngraded = requestedMode === 'investigate-estate' && !serverDataEnabled;
      const mode = estateDowngraded ? 'investigate' : requestedMode;
      // Grund der Rückstufung nur als Metadaten-Klasse (kein Inhalt): ohne ihn sieht der Betrieb nicht,
      // ob Freigabe/Lizenz fehlen oder Tableau Server für die Anfrage nicht verfügbar ist (Integration
      // aus, Site nicht zugeordnet, Anmeldung abgelaufen, Username-Claim fehlt).
      const estateDowngradeReason = !estateDowngraded ? null
        : !c.get('userAccess')?.tableauApi ? 'tableau_api_access'
          : !tableauServerEnabled ? 'tableau_unavailable'
            : !c.get('userAccess')?.serverData ? 'server_data_access' : 'server_data_license';
      if (estateDowngradeReason) logger.info('investigate-estate downgraded', { reason: estateDowngradeReason });

      // Modellwahl über den Admin-Katalog (Admin-UI → „Modelle") — Regeln
      // und Fail-Closed-Verhalten in resolveModel() oben.
      let catalog: ModelOption[] | null = null;
      let catalogFailed = false;
      if (memoryStore) {
        try {
          catalog = await memoryStore.getModelCatalog();
        } catch (err) {
          catalogFailed = true;
          logger.warn('model catalog read failed — restricting to allowlist/default', {
            name: err instanceof Error ? err.name : 'unknown',
          });
        }
      }
      const resolved = resolveModel({
        defaultModel: config.defaultModel,
        envAllowlist: config.modelAllowlist,
        catalog,
        catalogFailed,
        requested: req.model,
      });
      if (!resolved.ok) {
        return c.json({ error: `Modell nicht erlaubt: ${req.model}` }, 400);
      }
      const model = resolved.model;

      // Mit aktivem Scope-Guard braucht jeder Request eine Nutzerfrage in der
      // Historie — eine Historie ganz ohne user-Message ist kein legitimer
      // Chat-Verlauf (die Extension beginnt jeden Turn mit einer Frage) und
      // wäre sonst ein ungeprüfter Weg, Inhalte ans Hauptmodell zu schicken.
      const scopeQuestion = config.scopeGuardEnabled
        ? extractLatestUserMessage(req.messages)
        : null;
      if (config.scopeGuardEnabled && scopeQuestion === null) {
        return c.json({ error: 'Ungültiger Request: keine Nutzernachricht im Verlauf' }, 400);
      }

      // Zählt NUR frische Nutzerfragen (letzte Message = user, kein Retry
      // desselben Turns) und wird erst NACH dem Scope-Guard aufgerufen —
      // abgelehnte Off-Topic-Fragen sind keine Dashboard-Fragen.
      const recordQuestion = (): void => {
        if (!memoryStore || req.retry === true) return;
        if (req.messages[req.messages.length - 1]?.role !== 'user') return;
        // Anonyme Nutzungsstatistik: NUR ein aggregierter Zähler pro Modell,
        // fire-and-forget — nie Inhalte oder eine User-ID (siehe memory/store.ts).
        memoryStore.recordUsage([{ metric: 'chat_turn', key: model }]).catch(() => undefined);
        // Dashboard-Nutzung pro Anwender — der Anwender nur als nicht
        // umkehrbares Pseudonym (usage-pseudonym.ts), ohne User-ID '' (=
        // unbekannt).
        if (!req.dashboardKey) return;
        const dashboardKey = req.dashboardKey;
        const userId = req.userId;
        void usageSalt()
          .then((salt) => memoryStore.recordDashboardUsage(dashboardKey, userId ? pseudonymizeUser(salt, userId) : ''))
          .catch(() => undefined);
      };

      return streamSSE(c, async (stream) => {
        const heartbeat = setInterval(() => {
          void stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => undefined);
        }, HEARTBEAT_MS);
        const started = Date.now();
        const abortSignal = c.req.raw.signal;

        try {
          // Themen-Scope-Guard: klassifiziert die neueste Nutzerfrage bei
          // JEDEM Request — auch bei Tool-Runden-Fortsetzungen, denn die
          // Historie ist client-geliefert und eine ungeprüfte Fortsetzung
          // wäre sonst eine triviale Umgehung (siehe llm/scope-guard.ts).
          if (config.scopeGuardEnabled && scopeQuestion !== null) {
            const verdict = await checkScope({
              client,
              model: config.scopeModel,
              context: req.context,
              messages: req.messages,
              question: scopeQuestion,
              signal: abortSignal,
              tableauServerEnabled,
              serverDataEnabled,
              watchEnabled,
            });
            if (abortSignal.aborted) return;
            if (verdict === 'out_of_scope') {
              logger.info('chat blocked by scope guard', {
                model,
                durationMs: Date.now() - started,
              });
              if (memoryStore) {
                memoryStore
                  .recordUsage([{ metric: 'scope_blocked', key: config.scopeModel }])
                  .catch(() => undefined);
              }
              await stream.writeSSE({
                event: 'delta',
                data: JSON.stringify({ content: SCOPE_REFUSAL_MESSAGE }),
              });
              await stream.writeSSE({
                event: 'done',
                data: JSON.stringify({ finishReason: 'stop' }),
              });
              return;
            }
            if (verdict === 'unavailable') {
              // Fail-open: die THEMEN-SCOPE-Regel im System-Prompt bleibt
              // als zweite Verteidigungslinie bestehen.
              logger.warn('scope guard unavailable — proceeding without it', {
                model: config.scopeModel,
              });
            }
          }

          recordQuestion();

          // Rückstufung sichtbar machen, ohne sich auf das Modell zu verlassen: der Hinweis im
          // System-Prompt wurde in der Praxis ignoriert. Nur bei einer frischen Nutzerfrage, nicht in
          // jeder Tool-Runde desselben Turns.
          if (estateDowngradeReason && req.messages[req.messages.length - 1]?.role === 'user') {
            await stream.writeSSE({
              event: 'delta',
              data: JSON.stringify({ content: `${ESTATE_DOWNGRADE_MESSAGES[estateDowngradeReason]}\n\n` }),
            });
          }

          let memoryFacts: string[] = [];
          // Der Antwortfokus gehört zu den gespeicherten eigenen Abfragen und ist
          // damit ebenfalls lizenzpflichtig — die Prüfung gehört hierher und nicht
          // in die Extension, sonst genügte ein direkter API-Aufruf mit
          // "answerFocus" im Body, um die Personalisierung ohne Lizenz zu bekommen.
          const answerFocus = req.answerFocus && (await hasEeFeature('savedQueries')) ? req.answerFocus : undefined;
          if (personalizationStore && req.userId && memoryLicensed) {
            try {
              memoryFacts = await personalizationStore.listFacts(req.userId);
            } catch (err) {
              logger.warn('memory read failed', {
                name: err instanceof Error ? err.name : 'unknown',
              });
            }
          }

          const externalTools = mcp ? await mcp.catalogue(authUser, req.registrationKey, abortSignal) : [];
          const tableauTools = tableauServerEnabled
            ? [TABLEAU_SEARCH_TOOL, ...TABLEAU_METADATA_TOOLS, TABLEAU_DATASOURCE_SEARCH_TOOL, ...(serverDataEnabled ? [TABLEAU_VIEW_DATA_TOOL, TABLEAU_DATASOURCE_FIELDS_TOOL, TABLEAU_DATASOURCE_QUERY_TOOL] : []), ...(watchEnabled ? [WATCH_PROPOSE_TOOL] : [])]
            : [];
          // Trust Layer (Kennzahlenkatalog, siehe shared/metrics.ts): Block und
          // Tool erscheinen nur, wenn der Admin tatsächlich Kennzahlen gepflegt
          // hat — ein leerer/nicht konfigurierter Katalog ändert nichts am Chat.
          let metricCatalogText = '';
          if (memoryStore) {
            try {
              const metrics = await memoryStore.getMetricCatalog();
              if (metrics && metrics.length > 0) metricCatalogText = renderMetricCatalogForPrompt(metrics);
            } catch (err) {
              logger.warn('metric catalog read failed — chat continues without it', {
                name: err instanceof Error ? err.name : 'unknown',
              });
            }
          }
          const metricTools = metricCatalogText ? [LOOKUP_METRIC_TOOL] : [];
          // Dashboard-Aktionen (Filter, Parameter, Markieren, Bereich) sind
          // Enterprise (Feature "actions") — ohne Lizenz kennt das Modell die
          // Aktionssyntax gar nicht (siehe system-prompt.ts).
          const actionsLicensed = await hasEeFeature('actions');
          const systemPrompt = buildSystemPrompt(
            req.context,
            // Die Bausteine baut die Enterprise-Edition; ohne Lizenz sind
            // beide Eingaben leer und der Abschnitt entfällt komplett.
            personalizationPromptSection({ facts: memoryFacts, answerFocus }),
            req.authorContext,
            actionsLicensed,
            metricCatalogText,
          ) + (externalTools.length > 0 ? MCP_PROMPT_SECTION : '')
            + (tableauServerEnabled ? TABLEAU_PROMPT_SECTION + TABLEAU_METADATA_PROMPT_SECTION + TABLEAU_DATASOURCE_PROMPT_SECTION : '')
            + (serverDataEnabled ? TABLEAU_VIEW_DATA_PROMPT_SECTION + TABLEAU_DATASOURCE_QUERY_PROMPT_SECTION : '')
            + (watchEnabled ? WATCH_PROMPT_SECTION : '')
            + (mode === 'investigate' || mode === 'investigate-estate' ? INVESTIGATE_PROMPT_SECTION : '')
            + (mode === 'investigate-estate' ? INVESTIGATE_ESTATE_PROMPT_SECTION : '')
            + (estateDowngraded ? INVESTIGATE_ESTATE_DOWNGRADE_NOTICE : '')
            + PROVENANCE_PROMPT_SECTION;
          const tools = [...toolDefinitions, ...tableauTools, ...metricTools, ...externalTools];

          // Erreicht eine Antwort das Ausgabelimit des Modells (finish_reason "length"), setzt die
          // Middleware sie selbst fort: gleiche Unterhaltung plus bisheriger Text und die Bitte, an
          // der Abbruchstelle weiterzuschreiben — im selben SSE-Stream, für die Extension nahtlos.
          // Lange Untersuchungsberichte würden sonst mitten im Satz enden. Höchstens
          // MAX_CONTINUATIONS Fortsetzungen, ohne neue Tool-Aufrufe (tool_choice "none").
          let messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            { role: 'system', content: systemPrompt },
            ...req.messages,
          ] as OpenAI.Chat.Completions.ChatCompletionMessageParam[];
          for (let segment = 0; ; segment += 1) {
            const segmentStarted = Date.now();
            let segmentText = '';
            let continueAnswer = false;
            const completion = await client.chat.completions.create(
              {
                model,
                messages,
                stream: true,
                stream_options: { include_usage: true },
                // Tools werden IMMER mitgesendet (auch bei toolChoice "none"):
                // die Historie kann tool-Messages enthalten, die manche Provider
                // ohne Tool-Definitionen ablehnen. "none" verbietet nur neue Calls.
                tools,
                tool_choice: segment > 0 || req.toolChoice === 'none' ? 'none' : 'auto',
              },
              { signal: abortSignal },
            );

            await pipeChatStream(completion, {
              onDelta: (content) => {
                segmentText += content;
                return stream.writeSSE({ event: 'delta', data: JSON.stringify({ content }) });
              },
              onToolCalls: async (toolCalls) => {
                if (memoryStore) {
                  memoryStore
                    .recordUsage(toolCalls.map((call) => ({ metric: 'tool_call', key: call.function.name })))
                    .catch(() => undefined);
                }
                const external = mcp ? await mcp.approvals(authUser, req.registrationKey, toolCalls, externalTools) : {};
                return stream.writeSSE({ event: 'tool_calls', data: JSON.stringify({ toolCalls, ...(Object.keys(external).length > 0 ? { external } : {}) }) });
              },
              onDone: async (data) => {
                logger.info('chat done', {
                  model,
                  durationMs: Date.now() - started,
                  finishReason: data.finishReason,
                  promptTokens: data.usage?.promptTokens,
                  completionTokens: data.usage?.completionTokens,
                  messages: req.messages.length,
                  ...(segment > 0 ? { continuation: segment } : {}),
                });
                // Betriebszahlen je Modell für die Admin-Übersicht (Aufrufe, Tokens, Antwortzeit) —
                // wie chat_turn nur aggregierte Tageszähler, nie Inhalte oder Personen. Jede Runde
                // (auch Tool-Runden und Fortsetzungen) ist ein eigener Modellaufruf.
                if (memoryStore) {
                  memoryStore.recordUsage([
                    { metric: 'llm_call', key: model },
                    { metric: 'llm_ms', key: model, count: Date.now() - segmentStarted },
                    { metric: 'llm_tokens_in', key: model, count: data.usage?.promptTokens ?? 0 },
                    { metric: 'llm_tokens_out', key: model, count: data.usage?.completionTokens ?? 0 },
                  ]).catch(() => undefined);
                }
                if (data.finishReason === 'length' && segmentText && segment < MAX_CONTINUATIONS) {
                  continueAnswer = true;
                  return;
                }
                // Fakten-Extraktion nur am Turn-ENDE (nicht nach Tool-Runden),
                // fire-and-forget mit günstigem Modell.
                if (personalizationStore && req.userId && memoryDeletionEpoch !== null && data.finishReason !== 'tool_calls') {
                  trackExtraction(extractFactsInBackground({
                    client,
                    model: config.memoryModel,
                    store: personalizationStore,
                    userId: req.userId,
                    messages: req.messages,
                    deletionEpoch: memoryDeletionEpoch,
                    logger,
                  }));
                }
                await stream.writeSSE({ event: 'done', data: JSON.stringify(data) });
              },
              onError: async (data) => {
                logger.warn('chat stream error', {
                  model,
                  durationMs: Date.now() - started,
                  source: data.source,
                });
                if (memoryStore) {
                  memoryStore.recordUsage([{ metric: 'chat_error', key: data.source }]).catch(() => undefined);
                }
                const safe =
                  data.source === 'upstream'
                    ? { ...data, message: classifyUpstreamError(undefined, data.message) }
                    : data;
                await stream.writeSSE({ event: 'error', data: JSON.stringify(safe) });
              },
            }, abortSignal);
            if (!continueAnswer || abortSignal.aborted) break;
            messages = [
              ...messages,
              { role: 'assistant', content: segmentText },
              { role: 'user', content: CONTINUE_AFTER_LENGTH_PROMPT },
            ];
          }
        } catch (err) {
          if (abortSignal.aborted) {
            logger.debug('chat aborted by client', { model, durationMs: Date.now() - started });
            return;
          }
          let message: string;
          let retryable = true;
          if (err instanceof OpenAI.APIError) {
            message = classifyUpstreamError(err.status, err.message);
            retryable = err.status === undefined || err.status >= 500 || err.status === 429;
            logger.error('chat upstream request failed', { model, status: err.status, name: err.name });
          } else {
            message = classifyUpstreamError(undefined, err instanceof Error ? err.message : '');
            logger.error('chat request failed', { model, name: err instanceof Error ? err.name : 'unknown' });
          }
          await stream
            .writeSSE({
              event: 'error',
              data: JSON.stringify({ message, source: 'upstream', retryable }),
            })
            .catch(() => undefined);
        } finally {
          clearInterval(heartbeat);
        }
      });
    },
  );

  return app;
}
