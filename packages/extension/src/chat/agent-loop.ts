import {
  MAX_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_TOOL_ARG_CHARS,
  MAX_TOOL_CALLS_PER_TURN,
  extractSuggestions,
  t,
  type ChatMessage,
  type ChatMode,
  type DoneEventData,
  type Suggestions,
  type ToolCall,
  type ToolCallsEventData,
} from '@openvizpilot/shared';
import { streamChat } from './sse-client';

/**
 * Rundenbudget je Modus (W3 Untersuchungsmodus: mehr Schritte für Plan +
 * Belege; W7/W8 Umgebungsweite Untersuchung: noch mehr Schritte, da Datenquellen
 * gesucht, ihre Felder gelesen und mehrere eigene Abfragen gestellt bzw. bis zu
 * 5 fremde Views serverseitig gelesen werden).
 */
export const TOOL_ROUNDS_BY_MODE: Record<ChatMode, number> = {
  ask: 5,
  investigate: 12,
  'investigate-estate': 24,
};

/** @deprecated Beibehalten für externe Referenzen — Budget ist jetzt modusabhängig, siehe TOOL_ROUNDS_BY_MODE. */
export const MAX_TOOL_ROUNDS = TOOL_ROUNDS_BY_MODE.ask;

/** Grobes Zeichen-Budget für die mitgesendete Historie (~15–20k Tokens). */
const MAX_HISTORY_CHARS = 60_000;

/** Obergrenze je Request in Bytes — knapp unter dem Body-Limit der Middleware (1 MiB). */
const MAX_REQUEST_BYTES = 1_000_000;

/** So viel bleibt von einem älteren Tool-Ergebnis, wenn der Request sonst zu groß würde. */
const SHORTENED_RESULT_CHARS = 400;

/**
 * Platz, den eine weitere Tool-Runde schlimmstenfalls dauerhaft belegt (Text und
 * Argumente sind nicht kürzbar, Tool-Ergebnisse schon); bis zu 3 Bytes je Zeichen.
 */
const TOOL_ROUND_RESERVE_BYTES = 3 * (MAX_MESSAGE_CHARS + MAX_TOOL_CALLS_PER_TURN * (MAX_TOOL_ARG_CHARS + 2 * SHORTENED_RESULT_CHARS));

export interface ToolRunInfo {
  id: string;
  name: string;
  argsJson: string;
  status: 'running' | 'done';
  resultPreview?: string;
}

export interface AgentCallbacks {
  /** Neue LLM-Runde beginnt — die UI legt eine neue Assistant-Bubble an. */
  onRoundStart(): void;
  onAssistantDelta(text: string): void;
  /** Finale, um den Suggestions-Block bereinigte Antwort (ersetzt den gestreamten Text). */
  onAssistantFinal(text: string): void;
  /** Anschlussfragen/Aktions-VORSCHLÄGE — Ausführung nur nach User-Klick. */
  onSuggestions(suggestions: Suggestions): void;
  onToolRun(info: ToolRunInfo): void;
  onNotice(text: string): void;
  onError(message: string, retryable: boolean): void;
  onDone(data: DoneEventData): void;
}

export interface AgentDeps {
  /** '' = gleicher Origin (Dev-Proxy bzw. Prod-Serving durch die Middleware). */
  backendUrl: string;
  /** Optionaler Auth-Token der Middleware (OVP_API_AUTH_TOKEN). */
  apiToken?: string;
  model?: string;
  /** Obfuskierte Tableau-User-ID für das serverseitige User-Memory. */
  userId?: string;
  /** Vom Workbook-Autor gepflegtes Glossar/KPI-Definitionen (DATEN, siehe system-prompt.ts). */
  authorContext?: string;
  /** Antwortfokus des Users für dieses Dashboard (DATEN, siehe system-prompt.ts). */
  answerFocus?: string;
  /** Dashboard-Name — nur für die anonyme Nutzungsstatistik pro Dashboard. */
  dashboardKey?: string;
  /** Registrierungsschlüssel (`dashboard:<uuid>`) — Tableau-Site-Zuordnung und MCP-Sites. */
  registrationKey?: string;
  /** Untersuchungsmodus vs. normaler Chat (Default 'ask') — steuert Rundenbudget und Server-Prompt-Abschnitt. */
  mode?: ChatMode;
  /** Überschreibt das Rundenbudget je Modus (Workbook-Einstellung). */
  maxToolRounds?: number;
  getContext(): Promise<string>;
  executeTool(call: ToolCall, approval?: NonNullable<ToolCallsEventData['external']>[string], signal?: AbortSignal): Promise<string>;
}

/**
 * Extension-getriebener Agenten-Loop (statuslose Middleware):
 * pro Runde ein /api/chat-Call; liefert die Runde tool_calls, führt die
 * Extension sie aus und ruft mit den Ergebnissen erneut auf.
 *
 * Invarianten (Review-gehärtet):
 * - Jede assistant-Message mit tool_calls bekommt IMMER für jede call-id eine
 *   tool-Message — auch bei Abbruch (synthetisches Ergebnis). Sonst lehnen
 *   OpenAI-kompatible Provider die Historie dauerhaft mit 400 ab.
 * - Nach einem Abort mutiert der überholte Turn die Historie nicht mehr.
 * - Message-Inhalte werden auf die Server-Schema-Limits gekappt.
 */
export class ChatSession {
  messages: ChatMessage[] = [];
  private abortController: AbortController | null = null;
  running = false;
  /**
   * Frage des laufenden Turns, solange noch der Dashboard-Kontext gelesen wird — bis dahin ging sie nicht ans
   * Modell. `previousCounted` gehört zur Frage davor: Wird diese hier verworfen, lässt sich jene noch wiederholen.
   */
  private unsentQuestion: { message: ChatMessage; previousCounted: boolean } | null = null;
  /** Der Server hat die aktuelle Frage angenommen und damit in der Statistik gezählt. */
  private questionCounted = false;

  /**
   * Bricht den laufenden Turn ab; true nur, wenn wirklich einer lief und noch nicht abgebrochen war.
   * `dropUnsent`: Die Person hat selbst gestoppt — eine noch nicht gesendete Frage ginge sonst mit der
   * nächsten zusammen ans Modell. Bei einer Unterbrechung bleibt sie für „Erneut versuchen“ stehen.
   */
  stop(options: { dropUnsent?: boolean } = {}): boolean {
    const active = this.running && this.abortController?.signal.aborted === false;
    this.abortController?.abort();
    if (active && options.dropUnsent && this.unsentQuestion && this.messages.at(-1) === this.unsentQuestion.message) {
      this.messages.pop();
      this.questionCounted = this.unsentQuestion.previousCounted;
    }
    return active;
  }

  /**
   * Verwirft die Unterhaltung (Abmelden, andere Person). Ein noch auslaufender
   * Turn hält das alte Array und kann die neue Historie nicht mehr verändern.
   */
  reset(): void {
    this.stop();
    this.messages = [];
    this.running = false;
    this.abortController = null;
  }

  /**
   * @param userText Neue User-Nachricht — oder null für einen Retry auf der
   *                 bestehenden Historie (nach einem Fehler).
   */
  async runTurn(userText: string | null, deps: AgentDeps, cb: AgentCallbacks): Promise<void> {
    if (this.running) {
      this.stop();
    }
    const abort = new AbortController();
    this.abortController = abort;
    this.running = true;
    const messages = this.messages;
    const question: ChatMessage | null = userText === null ? null : { role: 'user', content: userText.slice(0, MAX_MESSAGE_CHARS) };
    const questionLeftBehind = () => {
      if (question && this.unsentQuestion?.message === question) this.unsentQuestion = null;
    };

    // Hängt ein überholter Turn noch im Kontext, gehört seine Frage jetzt zu diesem hier.
    this.unsentQuestion = null;

    try {
      // Vor dem ersten await: Scheitert der Kontext oder bricht der Turn dort ab,
      // braucht "Erneut versuchen" die Frage bereits in der Historie.
      if (question) {
        messages.push(question);
        this.unsentQuestion = { message: question, previousCounted: this.questionCounted };
        this.questionCounted = false;
      }
      const context = await deps.getContext();
      questionLeftBehind();
      if (abort.signal.aborted) return;

      let toolChoice: 'auto' | 'none' = 'auto';
      const maxRounds = deps.maxToolRounds ?? TOOL_ROUNDS_BY_MODE[deps.mode ?? 'ask'];
      const budgetNotice = () =>
        cb.onNotice(
          deps.mode === 'investigate' || deps.mode === 'investigate-estate'
            ? t('app.chat.toolBudgetReachedInvestigate')
            : t('app.chat.toolBudgetReached'),
        );
      for (let round = 1; ; round++) {
        const base = {
          model: deps.model,
          context,
          userId: deps.userId,
          authorContext: deps.authorContext,
          answerFocus: deps.answerFocus,
          dashboardKey: deps.dashboardKey,
          registrationKey: deps.registrationKey,
          mode: deps.mode,
          // Nur beim Retry nach Fehler (userText === null) — sonst zählte
          // die Statistik dieselbe Frage doppelt. Kam der erste Versuch nie
          // beim Zähler an (401, 503, offline), zählt sie erst jetzt.
          ...(userText === null && round === 1 && this.questionCounted ? { retry: true } : {}),
        };
        // 100 Bytes für toolChoice und die Klammerung der Nachrichten.
        const messageBytes = MAX_REQUEST_BYTES - jsonBytes(base) - 100;
        if (toolChoice === 'auto' && !hasRoomForToolRound(messages, messageBytes)) {
          // Rechtzeitig abschließen: Über den Server-Limits scheiterte auch jeder Retry.
          toolChoice = 'none';
          budgetNotice();
        }
        cb.onRoundStart();
        let assistantText = '';
        let toolCalls: ToolCall[] | null = null;
        let external: ToolCallsEventData['external'];
        let doneData: DoneEventData | null = null;

        try {
          const request = {
            ...base,
            messages: shortenToolResults(trimHistory(messages), messageBytes),
            toolChoice,
          };
          const onAccepted = () => {
            if (!abort.signal.aborted) this.questionCounted = true;
          };
          for await (const ev of streamChat(deps.backendUrl, request, abort.signal, deps.apiToken, onAccepted)) {
            if (abort.signal.aborted) return;
            switch (ev.event) {
              case 'delta':
                assistantText += ev.data.content;
                cb.onAssistantDelta(ev.data.content);
                break;
              case 'tool_calls':
                toolCalls = ev.data.toolCalls;
                external = ev.data.external;
                break;
              case 'done':
                doneData = ev.data;
                break;
              case 'error':
                // Partielle Assistant-Antwort NICHT in die Historie übernehmen —
                // ein Retry generiert sie sauber neu.
                cb.onError(ev.data.message, ev.data.retryable);
                return;
            }
          }
        } catch (err) {
          if (abort.signal.aborted) return;
          cb.onError(err instanceof Error ? err.message : String(err), true);
          return;
        }
        if (abort.signal.aborted) return;

        if (!doneData && !toolCalls) {
          // Stream endete ohne done/error (abgerissene Verbindung, kein SSE):
          // Teilantwort NICHT als vollständig committen.
          cb.onError(t('app.chat.connectionLost'), true);
          return;
        }

        if (toolCalls && toolCalls.length > 0 && toolChoice !== 'none') {
          // Auch in Tool-Runden: ein etwaiger <suggestions>-Block ist Meta-
          // Inhalt und bleibt aus Historie und Anzeige draußen (Chips gibt es
          // nur am Turn-Ende).
          const { text: roundText } = extractSuggestions(assistantText);
          messages.push({
            role: 'assistant',
            content: roundText.slice(0, MAX_MESSAGE_CHARS),
            tool_calls: toolCalls,
          });
          cb.onAssistantFinal(roundText);
          // Sequentiell: die Extensions API erlaubt nur einen aktiven Reader.
          for (const call of toolCalls) {
            let content: string;
            if (abort.signal.aborted) {
              // Paar trotzdem vervollständigen — sonst ist die Historie invalide.
              content = TOOL_ABORTED_RESULT;
            } else {
              cb.onToolRun({
                id: call.id,
                name: call.function.name,
                argsJson: call.function.arguments,
                status: 'running',
              });
              try {
                content = await deps.executeTool(call, external?.[call.id], abort.signal);
              } catch (err) {
                // Auch ein geworfener Abbruch oder Fehler braucht ein Ergebnis zur call-id.
                content = abort.signal.aborted
                  ? TOOL_ABORTED_RESULT
                  : `Fehler bei der Tool-Ausführung: ${err instanceof Error ? err.message : String(err)}`.slice(0, MAX_MESSAGE_CHARS);
              }
              // Unterhaltung inzwischen verworfen: nichts mehr anzeigen.
              if (this.messages !== messages) return;
              cb.onToolRun({
                id: call.id,
                name: call.function.name,
                argsJson: call.function.arguments,
                status: 'done',
                // Watch-Vorschläge ungekürzt: die Bestätigungskarte parst sie (Umfang durch das Regel-Schema begrenzt).
                resultPreview: call.function.name === 'propose_watch_rule' ? content : content.slice(0, 1500),
              });
            }
            messages.push({ role: 'tool', tool_call_id: call.id, content });
          }
          if (abort.signal.aborted) return;
          if (round >= maxRounds) {
            toolChoice = 'none';
            budgetNotice();
          }
          continue;
        }

        {
          // Suggestions-Block ist Meta-Inhalt: aus Anzeige UND Historie entfernen.
          const { text: finalText, suggestions } = extractSuggestions(assistantText);
          // z. B. wenn ein Provider toolChoice "none" ignoriert und statt Text wieder Tool-Calls liefert.
          if (!finalText.trim() && !suggestions) {
            cb.onError(t(doneData?.finishReason === 'length' ? 'app.chat.emptyAnswerLength' : 'app.chat.emptyAnswer'), true);
            return;
          }
          messages.push({ role: 'assistant', content: finalText.slice(0, MAX_MESSAGE_CHARS) });
          cb.onAssistantFinal(finalText);
          if (suggestions) {
            cb.onSuggestions(suggestions);
          }
          cb.onDone(doneData ?? { finishReason: 'unknown' });
        }
        return;
      }
    } catch (err) {
      // Fängt auch Rejections aus getContext() — nie unhandled.
      if (!abort.signal.aborted) {
        cb.onError(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      questionLeftBehind();
      // Nur der noch aktuelle Turn darf den Session-Zustand zurücksetzen —
      // sonst schaltet ein überholter Turn den Nachfolger auf "nicht laufend".
      if (this.abortController === abort) {
        this.running = false;
        this.abortController = null;
      }
    }
  }
}

/** Neutral, denn auch ein Ausfall bricht ab: „durch den Benutzer“ hielte das Modell beim Retry von der Abfrage ab. */
const TOOL_ABORTED_RESULT = 'Tool-Ausführung abgebrochen, kein Ergebnis. Bei Bedarf erneut ausführen.';

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Kürzt Tool-Ergebnisse von den ältesten an, bis die Nachrichten in maxBytes
 * passen. Die Nachrichten selbst bleiben alle stehen, sonst fehlte einer
 * call-id ihr Ergebnis. Betrifft nur die Kopie für den Request.
 */
export function shortenToolResults(messages: ChatMessage[], maxBytes: number): ChatMessage[] {
  const result = [...messages];
  let bytes = jsonBytes(result);
  for (let i = 0; i < result.length && bytes > maxBytes; i++) {
    const m = result[i]!;
    if (m.role !== 'tool' || m.content.length <= 2 * SHORTENED_RESULT_CHARS) continue;
    const short: ChatMessage = {
      ...m,
      content: `${m.content.slice(0, SHORTENED_RESULT_CHARS)}\n[Älteres Tool-Ergebnis gekürzt — bei Bedarf erneut abfragen.]`,
    };
    bytes -= jsonBytes(m) - jsonBytes(short);
    result[i] = short;
  }
  return result;
}

/** Ob nach einer weiteren vollen Tool-Runde Nachrichtenzahl und Größe des aktuellen Turns noch unter den Server-Limits lägen. */
function hasRoomForToolRound(messages: ChatMessage[], maxBytes: number): boolean {
  let start = messages.length - 1;
  while (start > 0 && messages[start]?.role !== 'user') start--;
  const turn = messages.slice(Math.max(start, 0));
  return (
    turn.length + 1 + MAX_TOOL_CALLS_PER_TURN <= MAX_MESSAGES &&
    jsonBytes(shortenToolResults(turn, 0)) + TOOL_ROUND_RESERVE_BYTES <= maxBytes
  );
}

/**
 * Kürzt die Historie von vorn auf Zeichen- UND Message-Anzahl-Budget
 * (Server-Limit MAX_MESSAGES), immer an Turn-Grenzen. Der aktuelle Turn
 * (ab der letzten User-Message) wird NIE angeschnitten — lieber das
 * Zeichenbudget überschreiten als eine strukturell invalide Historie
 * (z. B. tool-Message ohne tool_calls-Vorgänger) zu erzeugen.
 */
export function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  const result = [...messages];

  const msgSize = (m: ChatMessage): number => {
    let n = m.content.length + 50;
    if (m.role === 'assistant' && m.tool_calls) {
      for (const t of m.tool_calls) {
        n += t.function.arguments.length + t.function.name.length + t.id.length + 20;
      }
    }
    return n;
  };
  const total = () => result.reduce((sum, m) => sum + msgSize(m), 0);
  const currentTurnStart = (): number => {
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i]?.role === 'user') return i;
    }
    return 0;
  };

  while ((total() > MAX_HISTORY_CHARS || result.length > MAX_MESSAGES) && currentTurnStart() > 0) {
    // Ältesten Turn vollständig entfernen: erste (User-)Message …
    result.shift();
    // … und alles bis zur nächsten User-Message hinterher (Turn-Grenze).
    while (result.length > 0 && result[0]?.role !== 'user') {
      result.shift();
    }
  }
  return result;
}
