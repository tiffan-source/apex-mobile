import type { AssistantEvent } from '@/application/ports/assistant-gateway';
import type { AccessTokenProvider } from '@/application/ports/auth-gateway';
import { akariQuotaOf } from '@/domain/akari/quota';
import {
  ManualTimers,
  SSE_OPENING,
  SSE_PING,
  settle,
  sseTurnSucceeded,
  writableStream,
} from '@/testing/event-streams';
import { HttpAssistantGateway, toAssistantEvent } from '../apex-brain/http-assistant-gateway';
import { HttpAuthGateway } from '../apex-brain/http-auth-gateway';
import { HttpObjectivesGateway } from '../apex-brain/http-objectives-gateway';
import { resolveApiUrl } from '../config/api-url';
import { parseStoredSession } from '../storage/stored-session';
import { createApexClient, failureOf } from './apex-client';

const BASE = 'https://api.apex.test';

type Handler = (request: Request) => Response | Promise<Response>;

/** Un serveur joué à la main : chaque requête reçue est gardée. */
function server(handler: Handler) {
  const received: { method: string; url: string; authorization: string | null; body: unknown }[] = [];
  const transport = async (request: Request) => {
    const text = await request.clone().text();
    received.push({
      method: request.method,
      url: request.url.replace(BASE, ''),
      authorization: request.headers.get('Authorization'),
      body: text ? JSON.parse(text) : undefined,
    });
    return handler(request);
  };
  return { received, transport };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

class FakeTokens implements AccessTokenProvider {
  current: string | null = 'jeton-1';
  renewals = 0;

  async accessToken() {
    return this.current;
  }

  async renewAfterRejection(rejected: string) {
    if (rejected !== this.current) return this.current;
    this.renewals += 1;
    this.current = `jeton-${this.renewals + 1}`;
    return this.current;
  }
}

describe('le client d’Apex Brain', () => {
  it('pose le jeton de la session sur chaque requête', async () => {
    const { received, transport } = server(() => json(200, { objectives: [] }));
    const client = createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport });
    const result = await new HttpObjectivesGateway(client).getObjectiveTree();
    expect(result).toEqual({ success: true, data: { objectives: [], tasks: [] } });
    expect(received).toEqual([
      { method: 'GET', url: '/v2/bff/objective-tree', authorization: 'Bearer jeton-1', body: undefined },
    ]);
  });

  it('après un 401, renouvelle la session une fois et rejoue la requête avec son corps', async () => {
    const tokens = new FakeTokens();
    const { received, transport } = server((request) =>
      request.headers.get('Authorization') === 'Bearer jeton-1'
        ? json(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } })
        : json(201, { id: 'p9', title: 'Courir', importance: 3, urgency: 2, done: false, objectiveId: 'e1' }),
    );
    const client = createApexClient({ baseUrl: BASE, tokens, fetch: transport });
    const result = await new HttpObjectivesGateway(client).addTask('e1', {
      title: 'Courir',
      importance: 3,
      urgency: 2,
    });
    expect(result).toEqual({
      success: true,
      data: { id: 'p9', title: 'Courir', importance: 3, urgency: 2, done: false, objectiveId: 'e1' },
    });
    expect(tokens.renewals).toBe(1);
    expect(received.map((item) => [item.authorization, item.body])).toEqual([
      ['Bearer jeton-1', { title: 'Courir', importance: 3, urgency: 2 }],
      ['Bearer jeton-2', { title: 'Courir', importance: 3, urgency: 2 }],
    ]);
  });

  it('ne part pas sans session', async () => {
    const tokens = new FakeTokens();
    tokens.current = null;
    const { received, transport } = server(() => json(200, {}));
    const client = createApexClient({ baseUrl: BASE, tokens, fetch: transport });
    const result = await new HttpObjectivesGateway(client).completeTask('p1');
    expect(result.success === false && result.error.code).toBe('SIGNED_OUT');
    expect(received).toEqual([]);
  });

  it('rend le code d’Apex Brain, jamais une exception', async () => {
    const { transport } = server(() =>
      json(404, { error: { code: 'TASK_NOT_FOUND', message: 'Task with ID p1 not found' } }),
    );
    const client = createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport });
    const result = await new HttpObjectivesGateway(client).completeTask('p1');
    expect(result).toEqual({
      success: false,
      error: { code: 'TASK_NOT_FOUND', message: 'Task with ID p1 not found', status: 404 },
    });
  });

  it('sans réseau, ou trop lent : un code du client', async () => {
    const offline = createApexClient({
      baseUrl: BASE,
      tokens: new FakeTokens(),
      fetch: async () => {
        throw new TypeError('Network request failed');
      },
    });
    const unreachable = await new HttpObjectivesGateway(offline).getObjectiveTree();
    expect(unreachable.success === false && unreachable.error.code).toBe('NETWORK_UNREACHABLE');

    const slow = createApexClient({
      baseUrl: BASE,
      tokens: new FakeTokens(),
      timeoutMs: 10,
      fetch: (request) =>
        new Promise((_, reject) =>
          request.signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    });
    const timedOut = await new HttpObjectivesGateway(slow).getObjectiveTree();
    expect(timedOut.success === false && timedOut.error.code).toBe('TIMEOUT');
  });

  it('une requête que son appelant abandonne s’arrête avec lui, avant comme après la réponse', async () => {
    const signals: AbortSignal[] = [];
    const answers: ((response: Response) => void)[] = [];
    const client = createApexClient({
      baseUrl: BASE,
      tokens: new FakeTokens(),
      fetch: (request) => {
        signals.push(request.signal);
        return new Promise<Response>((resolve, reject) => {
          answers.push(resolve);
          request.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    });

    // Abandonnée pendant qu'elle part.
    const early = new AbortController();
    const abandoned = client
      .GET('/v2/bff/objective-tree', { signal: early.signal })
      .catch(() => 'abandonnée');
    await settle();
    expect(signals[0]?.aborted).toBe(false);
    early.abort();
    expect(signals[0]?.aborted).toBe(true);
    expect(await abandoned).toBe('abandonnée');

    // Abandonnée une fois la réponse arrivée : le corps d'un flux, encore en lecture, s'arrête aussi.
    const late = new AbortController();
    const call = client.GET('/v2/bff/objective-tree', { signal: late.signal });
    await settle();
    answers[1]?.(json(200, { objectives: [] }));
    await call;
    expect(signals[1]?.aborted).toBe(false);
    late.abort();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('lit le détail des champs refusés, et se rabat sur un code sûr', () => {
    expect(
      failureOf(400, {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid',
          details: [{ path: 'title', message: 'Too small' }],
        },
      }),
    ).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Invalid',
      status: 400,
      details: [{ path: 'title', message: 'Too small' }],
    });
    expect(failureOf(502, 'Bad gateway').code).toBe('UNKNOWN_ERROR');
    expect(failureOf(418, null).code).toBe('UNREADABLE_RESPONSE');
  });

  it('garde le détail d’un refus quand c’est un objet, et rien d’autre', () => {
    const details = { limit: 3, used: 3, window: 'total', resetsAt: null };
    expect(
      failureOf(403, { error: { code: 'AKARI_QUOTA_EXCEEDED', message: 'Quota exceeded', details } }),
    ).toEqual({ code: 'AKARI_QUOTA_EXCEEDED', message: 'Quota exceeded', status: 403, details });
    // Ni un texte, ni une liste sans champ lisible ne passent pour un détail.
    expect(failureOf(403, { error: { code: 'FORBIDDEN', message: 'No', details: 'nope' } })).toEqual({
      code: 'FORBIDDEN',
      message: 'No',
      status: 403,
    });
    expect(
      failureOf(400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid', details: [42] } }),
    ).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Invalid',
      status: 400,
    });
  });
});

describe('les passerelles', () => {
  it('met l’arbre à plat : le parent d’une étape et le porteur d’un pas viennent de l’emboîtement', async () => {
    const node = (id: string, extra: object = {}) => ({
      id,
      title: id.toUpperCase(),
      description: '',
      why: '',
      dueDate: null,
      done: false,
      tasks: [],
      subObjectives: [],
      ...extra,
    });
    const { transport } = server(() =>
      json(200, {
        objectives: [
          node('o', {
            subObjectives: [
              node('e', {
                dueDate: '2027-04-01T00:00:00.000Z',
                tasks: [{ id: 'p', title: 'P', importance: 3, urgency: 2, done: true }],
                subObjectives: [node('s')],
              }),
            ],
          }),
          node('o2'),
        ],
      }),
    );
    const result = await new HttpObjectivesGateway(
      createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport }),
    ).getObjectiveTree();
    expect(
      result.success && result.data.objectives.map((objective) => [objective.id, objective.parentId]),
    ).toEqual([
      ['o', null],
      ['e', 'o'],
      ['s', 'e'],
      ['o2', null],
    ]);
    expect(result.success && result.data.tasks).toEqual([
      { id: 'p', title: 'P', importance: 3, urgency: 2, done: true, objectiveId: 'e' },
    ]);
  });

  it('nomme chaque commande, et rend l’élément tel que le serveur l’a enregistré', async () => {
    const objective = {
      id: 'o',
      title: 'O',
      description: '',
      why: 'Parce que',
      dueDate: null,
      parentObjectiveId: 'r',
      done: false,
    };
    const task = { id: 'p', title: 'P', importance: 4, urgency: 1, done: false, objectiveId: 'e' };
    const { received, transport } = server((request) =>
      json(200, request.url.includes('/tasks/') ? task : objective),
    );
    const gateway = new HttpObjectivesGateway(
      createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport }),
    );
    expect(await gateway.clarifyObjective('o', { why: 'Parce que' })).toEqual({
      success: true,
      data: {
        id: 'o',
        title: 'O',
        description: '',
        why: 'Parce que',
        dueDate: null,
        parentId: 'r',
        done: false,
      },
    });
    await gateway.renameObjective('o', 'O');
    await gateway.setObjectiveDeadline('o', '2027-04-01T00:00:00.000Z');
    await gateway.removeObjectiveDeadline('o');
    expect(await gateway.reprioritizeTask('p', { importance: 4, urgency: 1 })).toEqual({
      success: true,
      data: task,
    });
    await gateway.renameTask('p', 'P');
    await gateway.moveTask('p', 'e');
    await gateway.completeTask('p');
    await gateway.reopenTask('p');
    expect(received.map(({ method, url, body }) => [`${method} ${url}`, body])).toEqual([
      ['PATCH /v2/objectives/o/clarify', { why: 'Parce que' }],
      ['PATCH /v2/objectives/o/rename', { title: 'O' }],
      ['PATCH /v2/objectives/o/set-deadline', { dueDate: '2027-04-01T00:00:00.000Z' }],
      ['PATCH /v2/objectives/o/remove-deadline', undefined],
      ['PATCH /v2/tasks/p/reprioritize', { importance: 4, urgency: 1 }],
      ['PATCH /v2/tasks/p/rename', { title: 'P' }],
      ['PATCH /v2/tasks/p/move', { objectiveId: 'e' }],
      ['PATCH /v2/tasks/p/complete', undefined],
      ['PATCH /v2/tasks/p/reopen', undefined],
    ]);
  });

  it('efface un objectif ou un pas : 204 sans corps ; introuvable rend son code', async () => {
    const { received, transport } = server((request) =>
      request.url.endsWith('/v2/tasks/inconnu')
        ? json(404, { error: { code: 'TASK_NOT_FOUND', message: 'Task not found' } })
        : new Response(null, { status: 204 }),
    );
    const gateway = new HttpObjectivesGateway(
      createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport }),
    );
    expect(await gateway.deleteObjective('o')).toEqual({ success: true, data: undefined });
    expect(await gateway.deleteTask('p')).toEqual({ success: true, data: undefined });
    const missing = await gateway.deleteTask('inconnu');
    expect(!missing.success && missing.error.code).toBe('TASK_NOT_FOUND');
    expect(received.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'DELETE /v2/objectives/o',
      'DELETE /v2/tasks/p',
      'DELETE /v2/tasks/inconnu',
    ]);
  });

  it('lit l’état du workflow d’Akari, et répond à une demande d’accord', async () => {
    const state = {
      objectiveId: 'o',
      value: { ExecutingAllTool: 'WaitingForUserPermission' },
      status: 'awaiting-permission',
      activity: {
        step: 'awaiting-permission',
        elapsedMs: 1200,
        round: 1,
        done: ['saving-message', 'thinking', 'checking-permission'],
      },
      pendingToolCall: { id: 'c1', name: 'createSubObjective', arguments: { title: 'Portfolio' } },
      lastRegisteredMessage: null,
      lastError: null,
    };
    const { received, transport } = server(() => json(202, state));
    const gateway = new HttpAssistantGateway(
      createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport }),
    );
    const result = await gateway.respondToPermission('o', true, 'c1');
    expect(result.success && result.data.pendingToolCall?.name).toBe('createSubObjective');
    expect(result.success && result.data.activity).toEqual(state.activity);
    expect(result.success && 'value' in result.data).toBe(false);
    expect(received[0]).toMatchObject({
      url: '/v2/objectives/o/assistant/permission',
      body: { granted: true, toolCallId: 'c1' },
    });
  });

  it('rend le quota d’Akari épuisé avec son détail, que le domaine sait lire', async () => {
    const { received, transport } = server(() =>
      json(403, {
        error: {
          code: 'AKARI_QUOTA_EXCEEDED',
          message: 'Akari message quota exceeded (10/10, window month)',
          details: { limit: 10, used: 10, window: 'month', resetsAt: '2027-01-01T00:00:00.000Z' },
        },
      }),
    );
    const gateway = new HttpAssistantGateway(
      createApexClient({ baseUrl: BASE, tokens: new FakeTokens(), fetch: transport }),
    );
    const result = await gateway.sendMessage('o', 'Encore une question');
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: '/v2/objectives/o/assistant/messages',
      body: { message: 'Encore une question' },
    });
    expect(!result.success && akariQuotaOf(result.error)).toEqual({
      limit: 10,
      used: 10,
      window: 'month',
      resetsAt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('se connecte sans jeton, et passe le jeton à la main pour « me » et la déconnexion', async () => {
    const { received, transport } = server((request) =>
      request.url.endsWith('/logout')
        ? new Response(null, { status: 204 })
        : json(200, { id: 'u', name: 'Alice', email: 'alice@apex.test', roles: ['standard'] }),
    );
    const gateway = new HttpAuthGateway(createApexClient({ baseUrl: BASE, fetch: transport }));
    expect(await gateway.me('jeton-x')).toEqual({
      success: true,
      data: { id: 'u', name: 'Alice', email: 'alice@apex.test', roles: ['standard'] },
    });
    expect(await gateway.logout('jeton-x')).toEqual({ success: true, data: undefined });
    expect(received.map((item) => item.authorization)).toEqual(['Bearer jeton-x', 'Bearer jeton-x']);
  });

  it('lit les rôles de la personne à la connexion, à l’inscription et au renouvellement', async () => {
    const session = { accessToken: 'a', refreshToken: 'r', expiresAt: '2026-12-17T10:00:00.000Z' };
    const person = (roles: unknown) => ({ id: 'u', name: 'Alice', email: 'alice@apex.test', roles });
    const { received, transport } = server((request) => {
      if (request.url.endsWith('/login')) return json(200, { user: person(['standard']), session });
      if (request.url.endsWith('/register')) return json(201, { user: person(['standard']), session: null });
      // Un rôle que ce client ne connaît pas encore, et un rôle en double : le premier est ignoré.
      return json(200, { user: person(['premium', 'beta', 'standard', 'premium']), session });
    });
    const gateway = new HttpAuthGateway(createApexClient({ baseUrl: BASE, fetch: transport }));
    const credentials = { email: 'alice@apex.test', password: 'secret1' };

    const signedIn = await gateway.login(credentials);
    expect(signedIn.success && signedIn.data.user.roles).toEqual(['standard']);
    const registered = await gateway.register(credentials);
    expect(registered.success && registered.data).toEqual({
      user: { id: 'u', name: 'Alice', email: 'alice@apex.test', roles: ['standard'] },
      session: null,
    });
    const renewed = await gateway.refresh('r');
    expect(renewed.success && renewed.data.user.roles).toEqual(['standard', 'premium']);
    expect(received.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /v2/auth/login',
      'POST /v2/auth/register',
      'POST /v2/auth/refresh',
    ]);
  });
});

describe('le flux d’Akari', () => {
  const eventStream = (body: ReadableStream<Uint8Array> | null) =>
    new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

  /** Une passerelle sur un serveur joué à la main, avec des minuteries que le test avance. */
  function gateway(handler: Handler, tokens = new FakeTokens()) {
    const requests: Request[] = [];
    const timers = new ManualTimers();
    const client = createApexClient({
      baseUrl: BASE,
      tokens,
      fetch: async (request) => {
        requests.push(request);
        return handler(request);
      },
    });
    const events: AssistantEvent[] = [];
    let reopened = 0;
    const assistant = new HttpAssistantGateway(client, { timers });
    const follow = (objectiveId = 'o') =>
      assistant.followEvents(objectiveId, {
        onEvent: (event) => events.push(event),
        onReopen: () => {
          reopened += 1;
        },
      });
    return { requests, timers, tokens, events, follow, reopenings: () => reopened };
  }

  it('s’ouvre avec le jeton de la personne, et rend la réponse d’Akari que le serveur annonce', async () => {
    const stream = writableStream();
    const t = gateway(() => eventStream(stream.body));
    const close = t.follow();
    await settle();

    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.method).toBe('GET');
    expect(t.requests[0]?.url).toBe(`${BASE}/v2/objectives/o/assistant/events`);
    expect(t.requests[0]?.headers.get('Authorization')).toBe('Bearer jeton-1');
    expect(t.requests[0]?.headers.get('Accept')).toBe('text/event-stream');

    await stream.send(SSE_OPENING);
    await stream.send(SSE_PING);
    expect(t.events).toEqual([]);
    await stream.send(sseTurnSucceeded('m-akari'));
    expect(t.events).toEqual([{ type: 'turn.succeeded', replyMessageId: 'm-akari' }]);

    // Fermé, le flux abandonne sa requête : la connexion ne reste pas ouverte derrière l'écran.
    close();
    await settle();
    expect(t.requests[0]?.signal.aborted).toBe(true);
  });

  it('ne rend que les événements que ce client connaît', async () => {
    const stream = writableStream();
    const t = gateway(() => eventStream(stream.body));
    const close = t.follow();
    await settle();

    await stream.send('event: tree.changed\ndata: {"objectiveId":"o"}\n\n');
    await stream.send('event: turn.succeeded\ndata: pas du json\n\n');
    await stream.send('event: turn.succeeded\ndata: {"replyMessageId":42}\n\n');
    await stream.send('data: {"replyMessageId":"sans-type"}\n\n');
    expect(t.events).toEqual([]);

    expect(toAssistantEvent({ event: 'turn.succeeded', data: '{"replyMessageId":"m1"}', id: null })).toEqual({
      type: 'turn.succeeded',
      replyMessageId: 'm1',
    });
    expect(toAssistantEvent({ event: 'turn.succeeded', data: 'null', id: null })).toBeNull();
    close();
  });

  it('après un 401, renouvelle la session puis rouvre le flux', async () => {
    const stream = writableStream();
    const t = gateway((request) =>
      request.headers.get('Authorization') === 'Bearer jeton-1'
        ? json(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } })
        : eventStream(stream.body),
    );
    const close = t.follow();
    await settle();

    expect(t.tokens.renewals).toBe(1);
    expect(t.requests.map((request) => request.headers.get('Authorization'))).toEqual([
      'Bearer jeton-1',
      'Bearer jeton-2',
    ]);
    await stream.send(sseTurnSucceeded('m1'));
    expect(t.events).toHaveLength(1);
    close();
  });

  it('se rouvre après une coupure, avec le jeton du moment, et le dit', async () => {
    const first = writableStream();
    const second = writableStream();
    const bodies = [first.body, second.body];
    const t = gateway(() => eventStream(bodies.shift() ?? null));
    const close = t.follow();
    await settle();
    await first.send(SSE_OPENING);
    await first.end();

    // Le jeton a été renouvelé entre-temps par une autre requête.
    t.tokens.current = 'jeton-9';
    await t.timers.advance(3000);

    expect(t.requests.map((request) => request.headers.get('Authorization'))).toEqual([
      'Bearer jeton-1',
      'Bearer jeton-9',
    ]);
    expect(t.reopenings()).toBe(1);
    await second.send(sseTurnSucceeded('m2'));
    expect(t.events).toEqual([{ type: 'turn.succeeded', replyMessageId: 'm2' }]);
    close();
  });

  it.each([
    [
      'un objectif introuvable (404)',
      () => json(404, { error: { code: 'CONVERSATION_NOT_FOUND', message: 'no' } }),
    ],
    ['un refus de la demande (403)', () => json(403, { error: { code: 'FORBIDDEN', message: 'no' } })],
    ['un fetch qui ne lit pas au fil de l’eau', () => eventStream(null)],
  ])('s’arrête pour de bon devant %s', async (_cas, respond) => {
    const t = gateway(respond);
    t.follow();
    await settle();
    expect(t.requests).toHaveLength(1);
    expect(t.timers.delays).toEqual([]);
  });

  it('ne part pas sans session, et n’y revient pas', async () => {
    const tokens = new FakeTokens();
    tokens.current = null;
    const t = gateway(() => eventStream(null), tokens);
    t.follow();
    await settle();
    expect(t.requests).toEqual([]);
    expect(t.timers.delays).toEqual([]);
  });

  it.each([
    [
      'le serveur indisponible (503)',
      async () => json(503, { error: { code: 'UNKNOWN_ERROR', message: 'down' } }),
    ],
    [
      'trop de demandes (429)',
      async () => json(429, { error: { code: 'TOO_MANY_REQUESTS', message: 'slow' } }),
    ],
    ['un serveur qui demande d’attendre (425)', async () => json(425, {})],
    [
      'une réponse qui n’est pas un flux',
      async () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ],
    [
      'pas de réseau',
      async (): Promise<Response> => {
        throw new TypeError('Network request failed');
      },
    ],
  ])('réessaie plus tard devant %s', async (_cas, respond) => {
    const t = gateway(respond);
    const close = t.follow();
    await settle();
    expect(t.requests).toHaveLength(1);
    expect(t.timers.delays).toEqual([3000]);
    await t.timers.advance(3000);
    expect(t.requests).toHaveLength(2);
    expect(t.timers.delays).toEqual([6000]);
    close();
  });

  it('un 401 sans renouvellement possible (pas de réseau) : un nouvel essai, qui renouvelle et ouvre le flux', async () => {
    const tokens = new FakeTokens();
    const renew = tokens.renewAfterRejection.bind(tokens);
    // Le renouvellement n'aboutit pas d'abord : la session reste, le jeton refusé aussi.
    tokens.renewAfterRejection = async () => null;
    const stream = writableStream();
    const t = gateway(
      (request) =>
        request.headers.get('Authorization') === 'Bearer jeton-1'
          ? json(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } })
          : eventStream(stream.body),
      tokens,
    );
    const close = t.follow();
    await settle();
    expect(t.requests).toHaveLength(1);
    expect(t.timers.delays).toEqual([3000]);

    tokens.renewAfterRejection = renew;
    await t.timers.advance(3000);
    expect(t.requests.map((request) => request.headers.get('Authorization'))).toEqual([
      'Bearer jeton-1',
      'Bearer jeton-1',
      'Bearer jeton-2',
    ]);
    await stream.send(sseTurnSucceeded('m1'));
    expect(t.events).toHaveLength(1);
    close();
  });

  it('un jeton neuf que le serveur refuse encore : un nouvel essai, puis le flux s’arrête', async () => {
    const t = gateway(() => json(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } }));
    t.follow();
    await settle();
    // Le client a renouvelé la session et rejoué la requête : refusée encore.
    expect(t.requests).toHaveLength(2);
    expect(t.tokens.renewals).toBe(1);
    expect(t.timers.delays).toEqual([3000]);

    await t.timers.advance(3000);
    expect(t.requests).toHaveLength(4);
    expect(t.tokens.renewals).toBe(2);
    // Inutile d'insister : la session ne se renouvelle pas toutes les trente secondes pour un flux.
    expect(t.timers.delays).toEqual([]);
  });
});

describe('la configuration', () => {
  it("trouve l'adresse d'Apex Brain", () => {
    expect(resolveApiUrl({ configured: 'https://api.apex.app/', dev: false, os: 'ios' })).toBe(
      'https://api.apex.app',
    );
    expect(resolveApiUrl({ hostUri: '192.168.1.20:8081', dev: true, os: 'ios' })).toBe(
      'http://192.168.1.20:3000',
    );
    expect(resolveApiUrl({ hostUri: 'localhost:8081', dev: true, os: 'android' })).toBe(
      'http://10.0.2.2:3000',
    );
    expect(resolveApiUrl({ hostUri: null, dev: true, os: 'ios' })).toBe('http://localhost:3000');
    expect(() => resolveApiUrl({ dev: false, os: 'ios' })).toThrow('EXPO_PUBLIC_APEX_API_URL');
  });

  it('relit la session du coffre, ou repart sans', () => {
    const stored = {
      session: { accessToken: 'a', refreshToken: 'r', expiresAt: '2026-10-25T21:00:00.000Z' },
      user: { id: 'u', name: 'Alice', email: 'alice@apex.test', roles: ['standard', 'premium'] },
    };
    expect(parseStoredSession(JSON.stringify(stored))).toEqual(stored);
    expect(parseStoredSession('{"session":{}}')).toBeNull();
    expect(parseStoredSession('pas du json')).toBeNull();
    expect(parseStoredSession(null)).toBeNull();
  });

  it('relit sans rôle une session retenue avant les rôles, et ignore un rôle inconnu', () => {
    const session = { accessToken: 'a', refreshToken: 'r', expiresAt: '2026-10-25T21:00:00.000Z' };
    const person = { id: 'u', name: 'Alice', email: 'alice@apex.test' };
    expect(parseStoredSession(JSON.stringify({ session, user: person }))?.user).toEqual({
      ...person,
      roles: [],
    });
    expect(
      parseStoredSession(JSON.stringify({ session, user: { ...person, roles: ['beta', 'admin'] } }))?.user
        .roles,
    ).toEqual(['admin']);
  });
});
