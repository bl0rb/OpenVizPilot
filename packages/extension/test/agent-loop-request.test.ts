import { describe, expect, it, vi } from 'vitest';

/**
 * Vertrag zwischen Extension und Middleware: Was ChatSession.runTurn() pro
 * Runde tatsächlich an POST /api/chat schickt — insbesondere die
 * Kontextfelder (userId, authorContext, answerFocus, dashboardKey), die
 * serverseitig nur OPTIONAL verarbeitet werden und deren Fehlen sonst
 * lautlos Statistik oder Personalisierung leerlaufen ließe.
 */

const captured: Array<{ backendUrl: string; request: Record<string, unknown>; apiToken?: string }> = [];
/** true = der nächste gemockte Stream bricht mit einem retryable error ab. */
let failNext = false;
/** true = die nächste Anfrage scheitert, bevor der Server sie annimmt (401, 503, offline). */
let refuseNext = false;
let mixedToolsNext = false;
/**
 * true = der Stream liefert in JEDER Runde einen Tool-Call, solange
 * request.toolChoice nicht 'none' ist — simuliert ein Modell, das das
 * Rundenbudget ausschöpft (siehe Budget-Test unten). Danach (toolChoice
 * 'none', vom Loop selbst erzwungen) liefert er eine normale Textantwort.
 */
let toolLoopActive = false;
/** true = das Modell ignoriert toolChoice 'none' und liefert statt des Fazits wieder nur Tool-Calls. */
let ignoresToolChoice = false;
/** true = das Modell verbraucht sein Ausgabelimit, ohne Text zu liefern. */
let hitsLengthLimit = false;
const localCall = { id: 'local-call', type: 'function', function: { name: 'get_selected_marks', arguments: '{"worksheet":"Map"}' } };
const externalCall = { id: 'external-call', type: 'function', function: { name: 'mcp__web__search', arguments: '{"query":"Berlin"}' } };
/** > 1 = so viele parallele Tool-Calls je Runde, sonst nur loopCall. */
let callsPerRound = 1;
let callCounter = 0;
const approval = { ticket: 'signed-ticket', destination: 'https://search.example/mcp' };
const loopCall = { id: 'loop-call', type: 'function', function: { name: 'get_filters', arguments: '{}' } };

vi.mock('../src/chat/sse-client', () => ({
  // eslint-disable-next-line @typescript-eslint/require-await
  async *streamChat(backendUrl: string, request: Record<string, unknown>, _signal: AbortSignal, apiToken?: string, onAccepted?: () => void) {
    captured.push({ backendUrl, request, apiToken });
    if (refuseNext) {
      refuseNext = false;
      throw new Error('HTTP 503');
    }
    onAccepted?.();
    if (failNext) {
      failNext = false;
      yield { event: 'error', data: { message: 'kaputt', source: 'upstream', retryable: true } };
      return;
    }
    if (hitsLengthLimit) {
      yield { event: 'done', data: { finishReason: 'length' } };
      return;
    }
    if (mixedToolsNext) {
      mixedToolsNext = false;
      yield { event: 'tool_calls', data: { toolCalls: [localCall, externalCall], external: { 'external-call': approval } } };
      yield { event: 'done', data: { finishReason: 'tool_calls' } };
      return;
    }
    if (toolLoopActive) {
      if (request.toolChoice === 'none' && !ignoresToolChoice) {
        yield { event: 'delta', data: { content: 'Fazit' } };
        yield { event: 'done', data: { finishReason: 'stop' } };
        return;
      }
      const toolCalls = callsPerRound === 1 ? [loopCall] : Array.from({ length: callsPerRound }, () => ({ ...loopCall, id: `c${callCounter++}` }));
      yield { event: 'tool_calls', data: { toolCalls } };
      yield { event: 'done', data: { finishReason: 'tool_calls' } };
      return;
    }
    yield { event: 'delta', data: { content: 'ok' } };
    yield { event: 'done', data: { finishReason: 'stop' } };
  },
}));

const { ChatSession, TOOL_ROUNDS_BY_MODE } = await import('../src/chat/agent-loop');
const { chatRequestSchema, MAX_MESSAGES, t } = await import('@openvizpilot/shared');

const callbacks = () => ({ onRoundStart: vi.fn(), onAssistantDelta: vi.fn(), onAssistantFinal: vi.fn(), onSuggestions: vi.fn(), onToolRun: vi.fn(), onNotice: vi.fn(), onError: vi.fn(), onDone: vi.fn() });
type History = Array<{ role: string; content: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
/** Call-IDs ohne Tool-Ergebnis — OpenAI-kompatible Provider lehnen eine solche Historie mit 400 ab. */
function unansweredCalls(messages: History): string[] {
  const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  return messages.flatMap((m) => m.tool_calls ?? []).map((call) => call.id).filter((id) => !answered.has(id));
}

describe('ChatSession request contract', () => {
  it('routes mixed Tableau and external calls with matching grants and completes every tool pair', async () => {
    captured.length = 0;
    mixedToolsNext = true;
    const session = new ChatSession();
    const executeTool = vi.fn().mockResolvedValueOnce('Selected: Berlin').mockResolvedValueOnce('External source result');
    const callbacks = { onRoundStart: vi.fn(), onAssistantDelta: vi.fn(), onAssistantFinal: vi.fn(), onSuggestions: vi.fn(), onToolRun: vi.fn(), onNotice: vi.fn(), onError: vi.fn(), onDone: vi.fn() };
    await session.runTurn('Zusatzinformationen zur Region', { backendUrl: '', dashboardKey: 'dashboard:11111111-1111-4111-8111-111111111111', getContext: async () => '# Map', executeTool }, callbacks);
    expect(executeTool).toHaveBeenNthCalledWith(1, localCall, undefined, expect.any(AbortSignal));
    expect(executeTool).toHaveBeenNthCalledWith(2, externalCall, approval, expect.any(AbortSignal));
    expect(captured).toHaveLength(2);
    expect(captured[1]!.request.messages).toEqual([
      { role: 'user', content: 'Zusatzinformationen zur Region' },
      { role: 'assistant', content: '', tool_calls: [localCall, externalCall] },
      { role: 'tool', tool_call_id: localCall.id, content: 'Selected: Berlin' },
      { role: 'tool', tool_call_id: externalCall.id, content: 'External source result' },
    ]);
    expect(JSON.stringify(captured[1]!.request)).not.toContain('signed-ticket');
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('sends the user turn together with all context fields', async () => {
    captured.length = 0;
    const session = new ChatSession();
    const onAssistantFinal = vi.fn();
    const onDone = vi.fn();

    await session.runTurn(
      'Wie läuft es?',
      {
        backendUrl: 'https://chat.example.com',
        apiToken: 'tok',
        model: 'claude-sonnet-5',
        userId: 'tableau-user-1',
        authorContext: 'Glossar',
        answerFocus: 'Kurzfassung',
        dashboardKey: 'Rentabilität',
        registrationKey: 'dashboard:11111111-1111-4111-8111-111111111111',
        getContext: async () => '# Dashboard: Rentabilität',
        executeTool: async () => 'unused',
      },
      {
        onRoundStart: vi.fn(),
        onAssistantDelta: vi.fn(),
        onAssistantFinal,
        onSuggestions: vi.fn(),
        onToolRun: vi.fn(),
        onNotice: vi.fn(),
        onError: vi.fn(),
        onDone,
      },
    );

    expect(captured).toHaveLength(1);
    const { backendUrl, request, apiToken } = captured[0]!;
    expect(backendUrl).toBe('https://chat.example.com');
    expect(apiToken).toBe('tok');
    expect(request).toMatchObject({
      model: 'claude-sonnet-5',
      context: '# Dashboard: Rentabilität',
      toolChoice: 'auto',
      userId: 'tableau-user-1',
      authorContext: 'Glossar',
      answerFocus: 'Kurzfassung',
      dashboardKey: 'Rentabilität',
      registrationKey: 'dashboard:11111111-1111-4111-8111-111111111111',
    });
    expect(request.messages).toEqual([{ role: 'user', content: 'Wie läuft es?' }]);
    expect(request.retry).toBeUndefined();
    expect(onAssistantFinal).toHaveBeenCalledWith('ok');
    expect(onDone).toHaveBeenCalledWith({ finishReason: 'stop' });
  });

  it('marks a retry of the same turn so the server does not count the question twice', async () => {
    captured.length = 0;
    const session = new ChatSession();
    const deps = {
      backendUrl: '',
      dashboardKey: 'Rentabilität',
      getContext: async () => '# ctx',
      executeTool: async () => 'unused',
    };
    const cb = {
      onRoundStart: vi.fn(),
      onAssistantDelta: vi.fn(),
      onAssistantFinal: vi.fn(),
      onSuggestions: vi.fn(),
      onToolRun: vi.fn(),
      onNotice: vi.fn(),
      onError: vi.fn(),
      onDone: vi.fn(),
    };
    failNext = true;
    await session.runTurn('Frage', deps, cb); // Stream bricht ab → Fehlerbanner mit Retry
    expect(cb.onError).toHaveBeenCalledWith('kaputt', true);
    await session.runTurn(null, deps, cb); // Retry auf bestehender Historie
    expect(captured).toHaveLength(2);
    expect(captured[0]!.request.retry).toBeUndefined();
    expect(captured[1]!.request.retry).toBe(true);
    expect(captured[1]!.request.messages).toEqual(captured[0]!.request.messages);
  });

  it('sends the requested mode in every round (W3 Untersuchungsmodus)', async () => {
    captured.length = 0;
    const session = new ChatSession();
    const cb = {
      onRoundStart: vi.fn(),
      onAssistantDelta: vi.fn(),
      onAssistantFinal: vi.fn(),
      onSuggestions: vi.fn(),
      onToolRun: vi.fn(),
      onNotice: vi.fn(),
      onError: vi.fn(),
      onDone: vi.fn(),
    };
    await session.runTurn(
      'Warum ist die Marge gesunken?',
      { backendUrl: '', mode: 'investigate', getContext: async () => '# ctx', executeTool: async () => 'ok' },
      cb,
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]!.request.mode).toBe('investigate');
  });

  it('omits mode when not set (server defaults to "ask")', async () => {
    captured.length = 0;
    const session = new ChatSession();
    const cb = {
      onRoundStart: vi.fn(),
      onAssistantDelta: vi.fn(),
      onAssistantFinal: vi.fn(),
      onSuggestions: vi.fn(),
      onToolRun: vi.fn(),
      onNotice: vi.fn(),
      onError: vi.fn(),
      onDone: vi.fn(),
    };
    await session.runTurn('Hallo', { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => 'ok' }, cb);
    expect(captured[0]!.request.mode).toBeUndefined();
  });

  it('uses the mode-specific tool-round budget and notice text (ask: 5, investigate: 12)', async () => {
    toolLoopActive = true;
    try {
      captured.length = 0;
      const askSession = new ChatSession();
      const executeTool = vi.fn().mockResolvedValue('ok');
      const askCb = {
        onRoundStart: vi.fn(),
        onAssistantDelta: vi.fn(),
        onAssistantFinal: vi.fn(),
        onSuggestions: vi.fn(),
        onToolRun: vi.fn(),
        onNotice: vi.fn(),
        onError: vi.fn(),
        onDone: vi.fn(),
      };
      await askSession.runTurn('Warum?', { backendUrl: '', getContext: async () => '# ctx', executeTool }, askCb);
      // TOOL_ROUNDS_BY_MODE.ask Tool-Runden + eine abschließende Textrunde (toolChoice 'none').
      expect(captured).toHaveLength(TOOL_ROUNDS_BY_MODE.ask + 1);
      expect(askCb.onNotice).toHaveBeenCalledWith(t('app.chat.toolBudgetReached'));
      expect(askCb.onDone).toHaveBeenCalledWith({ finishReason: 'stop' });

      captured.length = 0;
      const investigateSession = new ChatSession();
      const investigateCb = {
        onRoundStart: vi.fn(),
        onAssistantDelta: vi.fn(),
        onAssistantFinal: vi.fn(),
        onSuggestions: vi.fn(),
        onToolRun: vi.fn(),
        onNotice: vi.fn(),
        onError: vi.fn(),
        onDone: vi.fn(),
      };
      await investigateSession.runTurn(
        'Warum?',
        { backendUrl: '', mode: 'investigate', getContext: async () => '# ctx', executeTool },
        investigateCb,
      );
      expect(captured).toHaveLength(TOOL_ROUNDS_BY_MODE.investigate + 1);
      expect(investigateCb.onNotice).toHaveBeenCalledWith(t('app.chat.toolBudgetReachedInvestigate'));

      // W7 Punkt 9: Umgebungsweite Untersuchung bekommt ein noch größeres
      // Rundenbudget (24) — bis zu 5 fremde Views serverseitig lesen und
      // aggregieren braucht mehr Schritte als eine reine Dashboard-Untersuchung.
      captured.length = 0;
      const estateSession = new ChatSession();
      const estateCb = {
        onRoundStart: vi.fn(),
        onAssistantDelta: vi.fn(),
        onAssistantFinal: vi.fn(),
        onSuggestions: vi.fn(),
        onToolRun: vi.fn(),
        onNotice: vi.fn(),
        onError: vi.fn(),
        onDone: vi.fn(),
      };
      await estateSession.runTurn(
        'Warum sinkt unser Umsatz über alle Workbooks?',
        { backendUrl: '', mode: 'investigate-estate', getContext: async () => '# ctx', executeTool },
        estateCb,
      );
      expect(TOOL_ROUNDS_BY_MODE['investigate-estate']).toBe(24);
      expect(captured).toHaveLength(TOOL_ROUNDS_BY_MODE['investigate-estate'] + 1);
      expect(estateCb.onNotice).toHaveBeenCalledWith(t('app.chat.toolBudgetReachedInvestigate'));
    } finally {
      toolLoopActive = false;
    }
  });
});

/** Wie die serverseitigen Tableau-Tools: wirft beim Abbruch, statt ein Ergebnis zu liefern. */
const throwsOnAbort = (_call: unknown, _approval: unknown, signal?: AbortSignal) =>
  new Promise<string>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

describe('ChatSession before the question reached the server', () => {
  const deps = { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => 'unused' };

  it('counts the question on the retry when the first attempt was refused, and only once after that', async () => {
    captured.length = 0;
    const session = new ChatSession();
    refuseNext = true;
    await session.runTurn('Frage', deps, callbacks());
    failNext = true;
    await session.runTurn(null, deps, callbacks());
    await session.runTurn(null, deps, callbacks());
    expect(captured.map(({ request }) => request.retry)).toEqual([undefined, undefined, true]);
    // Die nächste Frage beginnt von vorn.
    refuseNext = true;
    await session.runTurn('Frage 2', deps, callbacks());
    await session.runTurn(null, deps, callbacks());
    expect(captured.at(-1)!.request.retry).toBeUndefined();
  });

  it('drops a question the person stopped while the dashboard was still being read, but keeps an interrupted one', async () => {
    for (const [options, expected] of [[{ dropUnsent: true }, ['Korrigiert']], [{}, ['Falsch', 'Korrigiert']]] as const) {
      captured.length = 0;
      const session = new ChatSession();
      let ready = (_context: string) => undefined as void;
      const pending = session.runTurn('Falsch', { ...deps, getContext: () => new Promise<string>((resolve) => { ready = resolve; }) }, callbacks());
      session.stop(options);
      ready('# ctx');
      await pending;
      await session.runTurn('Korrigiert', deps, callbacks());
      expect((captured[0]!.request.messages as History).map((m) => m.content)).toEqual(expected);
    }
  });

  it('does not count an earlier question again after a newer one was dropped before sending', async () => {
    captured.length = 0;
    const session = new ChatSession();
    failNext = true;
    await session.runTurn('Frage A', deps, callbacks());
    const pending = session.runTurn('Frage B', deps, callbacks());
    session.stop({ dropUnsent: true });
    await pending;
    await session.runTurn(null, deps, callbacks());
    expect(captured.at(-1)!.request).toMatchObject({ retry: true, messages: [{ role: 'user', content: 'Frage A' }] });
  });

  it('keeps a question that a retry has already sent, even if the first attempt still hangs in the dashboard context', async () => {
    captured.length = 0;
    const session = new ChatSession();
    void session.runTurn('Frage', { ...deps, getContext: () => new Promise<string>(() => undefined) }, callbacks());
    session.stop();
    mixedToolsNext = true;
    const cb = callbacks();
    const retry = session.runTurn(null, { ...deps, executeTool: throwsOnAbort }, cb);
    await vi.waitFor(() => expect(cb.onToolRun).toHaveBeenCalled());
    session.stop({ dropUnsent: true });
    await retry;
    expect((session.messages as History)[0]).toEqual({ role: 'user', content: 'Frage' });
    // Auch solange die Antwort auf den Retry noch aussteht.
    const waiting = new ChatSession();
    void waiting.runTurn('Frage 2', { ...deps, getContext: () => new Promise<string>(() => undefined) }, callbacks());
    waiting.stop();
    const second = waiting.runTurn(null, deps, { ...callbacks(), onAssistantDelta: () => { waiting.stop({ dropUnsent: true }); } });
    await second;
    expect(waiting.messages).toEqual([{ role: 'user', content: 'Frage 2' }]);
  });

  it('keeps the question when a retry is stopped while the dashboard is being read', async () => {
    captured.length = 0;
    const session = new ChatSession();
    await session.runTurn('Frage', { ...deps, getContext: async () => { throw new Error('Kontext nicht lesbar'); } }, callbacks());
    const pending = session.runTurn(null, deps, callbacks());
    session.stop({ dropUnsent: true });
    await pending;
    await session.runTurn(null, deps, callbacks());
    expect(captured[0]!.request.messages).toEqual([{ role: 'user', content: 'Frage' }]);
  });
});

describe('ChatSession after an interrupted or failed tool', () => {
  it('completes the tool pairs when the tool throws on stop, so the next question is valid', async () => {
    captured.length = 0;
    mixedToolsNext = true;
    const session = new ChatSession();
    const cb = callbacks();
    const executeTool = vi.fn(throwsOnAbort);
    const pending = session.runTurn('Frage 1', { backendUrl: '', getContext: async () => '# ctx', executeTool }, cb);
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
    expect(session.stop()).toBe(true);
    expect(session.stop()).toBe(false);
    await pending;
    expect(cb.onError).not.toHaveBeenCalled();
    // Der Schritt dreht nicht endlos weiter.
    expect(cb.onToolRun.mock.calls.map(([info]) => info.status)).toEqual(['running', 'done']);

    await session.runTurn('Frage 2', { backendUrl: '', getContext: async () => '# ctx', executeTool }, callbacks());
    const messages = captured.at(-1)!.request.messages as History;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    // Auch ein Ausfall bricht so ab: Das Modell darf daraus keine Ablehnung durch die Person lesen.
    for (const tool of messages.filter((m) => m.role === 'tool')) expect(tool.content).toMatch(/erneut ausführen/);
    expect(JSON.stringify(messages)).not.toContain('Benutzer');
    expect(unansweredCalls(messages)).toEqual([]);
  });

  it('hands any other tool failure to the model as a result', async () => {
    captured.length = 0;
    mixedToolsNext = true;
    const session = new ChatSession();
    const cb = callbacks();
    await session.runTurn('Frage', { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => { throw new Error('kaputt'); } }, cb);
    const messages = captured.at(-1)!.request.messages as History;
    expect(unansweredCalls(messages)).toEqual([]);
    expect(messages[2]!.content).toContain('kaputt');
    expect(cb.onDone).toHaveBeenCalled();
  });

  it('keeps a discarded conversation out of the next one, even if its tool finishes later', async () => {
    captured.length = 0;
    mixedToolsNext = true;
    const session = new ChatSession();
    const cb = callbacks();
    let finish = (_result: string) => undefined as void;
    const pending = session.runTurn('Frage von A', { backendUrl: '', getContext: async () => '# ctx', executeTool: () => new Promise<string>((resolve) => { finish = resolve; }) }, cb);
    await vi.waitFor(() => expect(cb.onToolRun).toHaveBeenCalledTimes(1));
    session.reset();
    expect(session.running).toBe(false);
    await session.runTurn('Frage von B', { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => 'unused' }, callbacks());
    finish('Daten von A');
    await pending;
    expect(cb.onToolRun).toHaveBeenCalledTimes(1);
    expect(captured.at(-1)!.request.messages).toEqual([{ role: 'user', content: 'Frage von B' }]);
    expect(JSON.stringify(session.messages)).not.toContain('von A');
  });

  it('retries the question even if reading the dashboard context failed', async () => {
    captured.length = 0;
    const session = new ChatSession();
    const cb = callbacks();
    await session.runTurn('Frage', { backendUrl: '', getContext: async () => { throw new Error('Kontext nicht lesbar'); }, executeTool: async () => 'unused' }, cb);
    expect(cb.onError).toHaveBeenCalledWith('Kontext nicht lesbar', true);
    await session.runTurn(null, { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => 'unused' }, callbacks());
    expect(captured[0]!.request.messages).toEqual([{ role: 'user', content: 'Frage' }]);
  });
});

describe('ChatSession within the server limits', () => {
  const MAX_BODY_BYTES = 1024 * 1024;
  const bodyBytes = (request: unknown) => new TextEncoder().encode(JSON.stringify(request)).length;

  async function investigate(perRound: number, result: string, context = '# ctx') {
    toolLoopActive = true;
    callsPerRound = perRound;
    captured.length = 0;
    const cb = callbacks();
    try {
      await new ChatSession().runTurn('Warum?', { backendUrl: '', mode: 'investigate-estate', maxToolRounds: 50, getContext: async () => context, executeTool: async () => result }, cb);
    } finally {
      toolLoopActive = false;
      callsPerRound = 1;
    }
    for (const { request } of captured) {
      expect(chatRequestSchema.safeParse(request).success).toBe(true);
      expect(bodyBytes(request)).toBeLessThanOrEqual(MAX_BODY_BYTES);
      expect(unansweredCalls(request.messages as History)).toEqual([]);
    }
    expect(cb.onNotice).toHaveBeenCalledTimes(1);
    expect(cb.onNotice).toHaveBeenCalledWith(t('app.chat.toolBudgetReachedInvestigate'));
    expect(cb.onAssistantFinal).toHaveBeenLastCalledWith('Fazit');
    expect(cb.onDone).toHaveBeenCalled();
    return captured.map(({ request }) => request);
  }

  it('concludes before the message limit is reached (3 and 16 parallel calls)', async () => {
    for (const perRound of [3, 16]) {
      const requests = await investigate(perRound, 'ok');
      const last = requests.at(-1)!;
      expect(last.toolChoice).toBe('none');
      expect((last.messages as unknown[]).length).toBeGreaterThan(MAX_MESSAGES - 2 * 17);
    }
  });

  it('stays below the body limit including the context by shortening older results', async () => {
    // Drei Bytes je Zeichen: 20.000 Zeichen je Ergebnis sind 60 KB im Body.
    const requests = await investigate(2, '数'.repeat(20_000), '数'.repeat(24_000));
    // Die Größe allein beendet die Untersuchung nicht vorzeitig.
    expect(requests).toHaveLength(51);
    const tools = (requests.at(-1)!.messages as History).filter((m) => m.role === 'tool');
    expect(tools[0]!.content.length).toBeLessThan(1_000);
    expect(tools.at(-1)!.content).toHaveLength(20_000);
  });
});

describe('ChatSession.runTurn — leere Antwort', () => {
  it('names the output limit as the cause when it was used up before any answer', async () => {
    hitsLengthLimit = true;
    try {
      const cb = callbacks();
      await new ChatSession().runTurn('Warum?', { backendUrl: '', getContext: async () => '# ctx', executeTool: async () => 'ok' }, cb);
      expect(cb.onError).toHaveBeenCalledWith(t('app.chat.emptyAnswerLength'), true);
    } finally {
      hitsLengthLimit = false;
    }
  });

  it('reports it as a retryable error when the model ignores toolChoice "none", and keeps the history valid', async () => {
    captured.length = 0;
    toolLoopActive = true;
    ignoresToolChoice = true;
    try {
      const session = new ChatSession();
      const cb = callbacks();
      await session.runTurn('Warum?', { backendUrl: '', maxToolRounds: 1, getContext: async () => '# ctx', executeTool: async () => 'ok' }, cb);
      expect(cb.onError).toHaveBeenCalledWith(t('app.chat.emptyAnswer'), true);
      expect(cb.onDone).not.toHaveBeenCalled();
      const history = session.messages as History;
      expect(history.at(-1)?.role).toBe('tool');
      expect(unansweredCalls(history)).toEqual([]);
    } finally {
      toolLoopActive = false;
      ignoresToolChoice = false;
    }
  });
});
