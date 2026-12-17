import {
  ManualTimers,
  SSE_OPENING as OPENING,
  SSE_PING as PING,
  settle,
  sseTurnSucceeded,
  writableStream,
} from '@/testing/event-streams';
import {
  DEFAULT_RETRY_MS,
  EventStreamParser,
  IDLE_TIMEOUT_MS,
  MAX_LINE_LENGTH,
  MAX_RETRY_MS,
  followEventStream,
  type OpenedStream,
  type StreamEvent,
} from './event-stream';

/** Un flux ouvert, que le test écrit morceau par morceau. */
function stream() {
  const written = writableStream();
  return { ...written, opened: { kind: 'stream', body: written.body } as const satisfies OpenedStream };
}

const TURN = sseTurnSucceeded('m1', 'evt-1');

function parse(chunks: readonly string[]) {
  const events: StreamEvent[] = [];
  const retries: number[] = [];
  const comments: string[] = [];
  const parser = new EventStreamParser({
    onEvent: (event) => events.push(event),
    onRetry: (ms) => retries.push(ms),
    onComment: (text) => comments.push(text),
  });
  for (const chunk of chunks) parser.push(chunk);
  return { events, retries, comments };
}

describe('le découpage d’un flux d’événements', () => {
  it('lit ce qu’Apex Brain écrit : l’ouverture, une réponse d’Akari, un ping', () => {
    expect(parse([OPENING, TURN, PING])).toEqual({
      events: [{ event: 'turn.succeeded', data: '{"replyMessageId":"m1"}', id: 'evt-1' }],
      retries: [3000],
      comments: ['open', 'ping'],
    });
  });

  it('lit la même chose quand le flux arrive coupé n’importe où, octet par octet compris', () => {
    const whole = OPENING + TURN + PING + TURN.replace('evt-1', 'evt-2').replace('m1', 'm2');
    const expected = parse([whole]);
    expect(expected.events).toHaveLength(2);
    expect(parse([...whole])).toEqual(expected);
    for (let cut = 1; cut < whole.length; cut += 1) {
      expect(parse([whole.slice(0, cut), whole.slice(cut)])).toEqual(expected);
    }
  });

  it('accepte CRLF et CR, même quand un morceau finit entre le CR et le LF', () => {
    const event = { event: 'turn.succeeded', data: '{"replyMessageId":"m1"}', id: 'evt-1' };
    expect(parse([TURN.replace(/\n/g, '\r\n')]).events).toEqual([event]);
    expect(parse([TURN.replace(/\n/g, '\r')]).events).toEqual([event]);
    // Le CR finit un morceau, son LF ouvre le suivant : une seule fin de ligne, pas une ligne vide de plus.
    expect(parse(['data: un\r', '\ndata: deux\r', '\n\r', '\n']).events).toEqual([
      { event: 'message', data: 'un\ndeux', id: null },
    ]);
  });

  it('suit la norme : plusieurs lignes de données, « message » par défaut, l’id qui reste', () => {
    const { events } = parse([
      'data:sans espace\n\n',
      'data: une ligne\ndata: une autre\n\n',
      'id: 7\nevent: note\ndata: avec un id\n\n',
      'data: garde le dernier id\n\n',
      'data\n\n',
    ]);
    expect(events).toEqual([
      { event: 'message', data: 'sans espace', id: null },
      { event: 'message', data: 'une ligne\nune autre', id: null },
      { event: 'note', data: 'avec un id', id: '7' },
      { event: 'message', data: 'garde le dernier id', id: '7' },
      { event: 'message', data: '', id: '7' },
    ]);
  });

  it('ne remet rien sans données, et ignore ce qu’il ne connaît pas', () => {
    const result = parse([
      '\ufeffevent: seul\n\n',
      'retry: bientôt\nretry: 5000\n\n',
      'inconnu: valeur\nid: a\u0000b\ndata: après\n\n',
    ]);
    expect(result.events).toEqual([{ event: 'message', data: 'après', id: null }]);
    expect(result.retries).toEqual([5000]);
  });

  it('refuse une ligne sans fin, plutôt que de tout garder', () => {
    const parser = new EventStreamParser({ onEvent: () => undefined });
    const chunk = 'x'.repeat(MAX_LINE_LENGTH / 4);
    for (let pushed = 0; pushed < 4; pushed += 1) parser.push(chunk);
    expect(() => parser.push('x')).toThrow('Event stream line too long');
    // Des lignes finies, même nombreuses, ne s'accumulent pas.
    const fine = new EventStreamParser({ onEvent: () => undefined });
    for (let pushed = 0; pushed < 8; pushed += 1) fine.push(`data: ${chunk}\n\n`);
  });

  it('attend la fin d’une ligne avant de la lire', () => {
    const events: StreamEvent[] = [];
    const parser = new EventStreamParser({ onEvent: (event) => events.push(event) });
    parser.push('data: {"replyMessageId":"m1"}\n');
    expect(events).toEqual([]);
    parser.push('\n');
    expect(events).toHaveLength(1);
  });
});

describe('suivre un flux', () => {
  function follow(opens: ((signal: AbortSignal) => Promise<OpenedStream>)[]) {
    const timers = new ManualTimers();
    const events: StreamEvent[] = [];
    const signals: AbortSignal[] = [];
    let reopened = 0;
    const close = followEventStream({
      open: (signal) => {
        signals.push(signal);
        const next = opens.shift();
        if (!next) throw new Error('ouverture inattendue');
        return next(signal);
      },
      onEvent: (event) => events.push(event),
      onReopen: () => {
        reopened += 1;
      },
      timers,
    });
    return { timers, events, signals, close, reopenings: () => reopened };
  }

  it('lit les événements du flux ouvert, sans dire qu’il s’est rouvert', async () => {
    const first = stream();
    const t = follow([async () => first.opened]);
    await settle();
    await first.send(OPENING);
    await first.send(TURN);
    expect(t.events).toEqual([{ event: 'turn.succeeded', data: '{"replyMessageId":"m1"}', id: 'evt-1' }]);
    expect(t.reopenings()).toBe(0);
    t.close();
  });

  it('recolle un caractère coupé entre deux morceaux', async () => {
    const first = stream();
    const t = follow([async () => first.opened]);
    await settle();
    const bytes = new TextEncoder().encode('data: étape\n\n');
    // « é » tient sur deux octets : le premier finit un morceau, le second ouvre le suivant.
    await first.sendBytes(bytes.slice(0, 7));
    await first.sendBytes(bytes.slice(7));
    expect(t.events).toEqual([{ event: 'message', data: 'étape', id: null }]);
    t.close();
  });

  it('rouvre le flux quand le serveur le ferme, après le délai qu’il a donné, et le dit', async () => {
    const first = stream();
    const second = stream();
    const t = follow([async () => first.opened, async () => second.opened]);
    await settle();
    await first.send(': open\nretry: 4000\n\n');
    await first.end();

    expect(t.timers.delays).toEqual([4000]);
    await t.timers.advance(3999);
    expect(t.signals).toHaveLength(1);
    await t.timers.advance(1);
    expect(t.signals).toHaveLength(2);
    expect(t.reopenings()).toBe(1);

    await second.send(TURN);
    expect(t.events).toHaveLength(1);
    t.close();
  });

  it('rouvre aussi un flux coupé en pleine lecture', async () => {
    const first = stream();
    const second = stream();
    const t = follow([async () => first.opened, async () => second.opened]);
    await settle();
    await first.fail();
    await t.timers.advance(DEFAULT_RETRY_MS);
    expect(t.signals).toHaveLength(2);
    expect(t.reopenings()).toBe(1);
    t.close();
  });

  it('espace ses essais tant que le flux ne s’ouvre pas, puis repart du délai du serveur', async () => {
    const working = stream();
    const unavailable = async (): Promise<OpenedStream> => ({ kind: 'unavailable' });
    const failing = async (): Promise<OpenedStream> => {
      throw new TypeError('Network request failed');
    };
    const t = follow([
      unavailable,
      failing,
      unavailable,
      unavailable,
      unavailable,
      unavailable,
      unavailable,
      async () => working.opened,
      unavailable,
    ]);
    await settle();

    const waits: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const [delay] = t.timers.delays;
      waits.push(delay as number);
      await t.timers.advance(delay as number);
    }
    // 3 s, puis le double à chaque essai, sans dépasser une demi-minute.
    expect(waits).toEqual([3000, 6000, 12000, 24000, 30000, MAX_RETRY_MS, MAX_RETRY_MS]);
    expect(MAX_RETRY_MS).toBe(30_000);
    // Le premier flux ouvert n'est pas une réouverture : rien n'avait été suivi avant lui.
    expect(t.reopenings()).toBe(0);

    await working.end();
    expect(t.timers.delays).toEqual([DEFAULT_RETRY_MS]);
    t.close();
  });

  it('borne le délai que le serveur demande : ni rafale, ni plus d’une demi-minute', async () => {
    const eager = stream();
    const patient = stream();
    const last = stream();
    const t = follow([async () => eager.opened, async () => patient.opened, async () => last.opened]);
    await settle();
    await eager.send(': open\nretry: 0\n\n');
    await eager.end();
    expect(t.timers.delays).toEqual([1000]);
    await t.timers.advance(1000);

    await patient.send(': open\nretry: 3600000\n\n');
    await patient.end();
    expect(t.timers.delays).toEqual([MAX_RETRY_MS]);
    t.close();
  });

  it('rouvre un flux qui n’envoie pas des événements, en fermant sa connexion', async () => {
    const garbage = stream();
    const second = stream();
    const t = follow([async () => garbage.opened, async () => second.opened]);
    await settle();
    // Une ligne sans fin : ce n'est pas le flux d'Apex Brain.
    for (let sent = 0; sent < 5; sent += 1) await garbage.send('x'.repeat(MAX_LINE_LENGTH / 4));

    expect(t.signals[0]?.aborted).toBe(true);
    expect(garbage.state.cancelled).toBe(true);
    expect(t.timers.delays).toEqual([DEFAULT_RETRY_MS]);
    await t.timers.advance(DEFAULT_RETRY_MS);
    expect(t.signals).toHaveLength(2);
    t.close();
  });

  it('un jeton refusé : un nouvel essai, puis l’arrêt s’il est refusé encore', async () => {
    const unauthorized = async (): Promise<OpenedStream> => ({ kind: 'unauthorized' });
    const t = follow([unauthorized, unauthorized]);
    await settle();
    expect(t.timers.delays).toEqual([3000]);
    await t.timers.advance(3000);
    expect(t.signals).toHaveLength(2);
    // Inutile d'insister avec une session que le serveur n'accepte pas.
    expect(t.timers.delays).toEqual([]);
    await t.timers.advance(10 * MAX_RETRY_MS);
    expect(t.signals).toHaveLength(2);
    t.close();
  });

  it('un jeton refusé une fois, puis un flux ouvert : le refus suivant a droit à son essai', async () => {
    const unauthorized = async (): Promise<OpenedStream> => ({ kind: 'unauthorized' });
    const working = stream();
    const t = follow([
      unauthorized,
      async () => working.opened,
      unauthorized,
      async () => ({ kind: 'unavailable' }),
      unauthorized,
    ]);
    await settle();
    await t.timers.advance(3000);
    expect(t.signals).toHaveLength(2);
    await working.end();

    // Refusé de nouveau après avoir été ouvert : un essai, qui tombe sur une panne passagère, puis un refus.
    await t.timers.advance(3000);
    expect(t.signals).toHaveLength(3);
    expect(t.timers.delays).toEqual([3000]);
    await t.timers.advance(3000);
    expect(t.signals).toHaveLength(4);
    expect(t.timers.delays).toEqual([6000]);
    await t.timers.advance(6000);
    // Le second refus depuis la dernière ouverture arrête tout, même après une panne entre les deux.
    expect(t.signals).toHaveLength(5);
    expect(t.timers.delays).toEqual([]);
    t.close();
  });

  it('s’arrête quand le flux est refusé pour de bon', async () => {
    const t = follow([async () => ({ kind: 'gone' })]);
    await settle();
    expect(t.timers.delays).toEqual([]);
    await t.timers.advance(10 * MAX_RETRY_MS);
    expect(t.signals).toHaveLength(1);
    t.close();
  });

  it('tient pour morte une connexion muette depuis une minute, et la rouvre ; un ping la garde en vie', async () => {
    const first = stream();
    const second = stream();
    const t = follow([async () => first.opened, async () => second.opened]);
    await settle();
    await first.send(OPENING);

    // Un ping toutes les 25 secondes : la connexion vit.
    for (let ping = 0; ping < 4; ping += 1) {
      await t.timers.advance(25_000);
      await first.send(PING);
    }
    expect(t.signals).toHaveLength(1);
    expect(first.state.cancelled).toBe(false);

    // Puis plus rien.
    await t.timers.advance(IDLE_TIMEOUT_MS);
    expect(t.signals[0]?.aborted).toBe(true);
    expect(first.state.cancelled).toBe(true);
    await t.timers.advance(3000);
    expect(t.signals).toHaveLength(2);
    expect(t.reopenings()).toBe(1);
    t.close();
  });

  it('fermé, il abandonne la lecture, ne remet plus rien et ne se rouvre pas', async () => {
    const first = stream();
    const t = follow([async () => first.opened]);
    await settle();
    await first.send(OPENING);

    t.close();
    await settle();
    expect(t.signals[0]?.aborted).toBe(true);
    expect(first.state.cancelled).toBe(true);
    expect(t.timers.delays).toEqual([]);
    await t.timers.advance(10 * MAX_RETRY_MS);
    expect(t.signals).toHaveLength(1);
    expect(t.events).toEqual([]);
  });

  it('fermé pendant l’ouverture, il l’abandonne et rend le flux arrivé trop tard', async () => {
    const late = stream();
    let answer: (opened: OpenedStream) => void = () => undefined;
    const t = follow([() => new Promise<OpenedStream>((resolve) => (answer = resolve))]);
    await settle();

    t.close();
    expect(t.signals[0]?.aborted).toBe(true);
    answer(late.opened);
    await settle();
    expect(late.state.cancelled).toBe(true);
    expect(t.timers.delays).toEqual([]);
  });

  it('fermé pendant l’attente d’un nouvel essai, il ne réessaie pas', async () => {
    const t = follow([async () => ({ kind: 'unavailable' })]);
    await settle();
    expect(t.timers.delays).toEqual([3000]);
    t.close();
    expect(t.timers.delays).toEqual([]);
  });
});
