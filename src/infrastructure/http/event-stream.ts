import { SYSTEM_TIMERS, type Timers } from '@/application/ports/platform';

/*
 * Un flux d'événements du serveur (SSE, `text/event-stream`), lu au fil de l'eau. React Native n'a pas
 * d'`EventSource`, et celui des navigateurs n'envoie pas d'en-tête `Authorization` : le flux se lit donc par un
 * `fetch` dont le corps arrive par morceaux, et se découpe ici.
 *
 * Ce lecteur ne connaît ni Apex Brain, ni la session : celui qui l'appelle ouvre le flux (`open`) et lit ses
 * événements. Il servira tel quel au flux par personne (`GET /v2/events`, ADR 0014 d'Apex Brain).
 */

/** Un événement du flux : son type (`event`, « message » par défaut), ses données, son id. */
export type StreamEvent = {
  readonly event: string;
  readonly data: string;
  readonly id: string | null;
};

/** Une ligne plus longue que cela n'est pas un événement d'Apex Brain : la lecture s'arrête plutôt que de tout garder. */
export const MAX_LINE_LENGTH = 1_000_000;

type ParserHandlers = {
  readonly onEvent: (event: StreamEvent) => void;
  /** Le délai que le serveur demande avant de se reconnecter (champ `retry`), en millisecondes. */
  readonly onRetry?: (ms: number) => void;
  /** Un commentaire (`: ping`) : il ne dit rien, sinon que la connexion vit. */
  readonly onComment?: (text: string) => void;
};

/**
 * Le découpage du format `text/event-stream` (la norme HTML, « Server-sent events ») : des lignes finies par LF,
 * CRLF ou CR ; un champ et sa valeur séparés par « : » (une espace après est retirée) ; `data` répété donne
 * plusieurs lignes ; une ligne vide remet l'événement, s'il a des données ; une ligne qui commence par « : » est un
 * commentaire. Le texte arrive par morceaux, coupés n'importe où : une ligne n'est lue qu'une fois entière. Une
 * ligne sans fin (`MAX_LINE_LENGTH`) lève une erreur.
 */
export class EventStreamParser {
  /** Le début d'une ligne dont la fin n'est pas encore arrivée. */
  private buffer = '';
  private started = false;
  /** Le morceau précédent finissait par un CR : un LF en tête du suivant appartient à la même fin de ligne. */
  private afterCarriageReturn = false;
  private event = '';
  private data: string[] = [];
  private id: string | null = null;

  constructor(private readonly handlers: ParserHandlers) {}

  /** Un morceau du flux, déjà décodé. */
  push(chunk: string): void {
    if (chunk === '') return;
    let text = this.buffer + chunk;
    // La marque d'ordre des octets, en tête de flux, n'est pas du contenu.
    if (!this.started) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (this.afterCarriageReturn && text.startsWith('\n')) text = text.slice(1);
    this.afterCarriageReturn = false;

    let start = 0;
    for (;;) {
      const end = nextLineEnd(text, start);
      if (end === -1) break;
      this.readLine(text.slice(start, end));
      start = end + 1;
      if (text[end] === '\r') {
        // CRLF est une seule fin de ligne, même quand le LF n'arrive qu'avec le morceau suivant.
        if (start === text.length) this.afterCarriageReturn = true;
        else if (text[start] === '\n') start += 1;
      }
    }
    this.buffer = text.slice(start);
    if (this.buffer.length > MAX_LINE_LENGTH) throw new Error('Event stream line too long');
  }

  private readLine(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) {
      this.handlers.onComment?.(line.slice(1).trim());
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const raw = colon === -1 ? '' : line.slice(colon + 1);
    const value = raw.startsWith(' ') ? raw.slice(1) : raw;
    switch (field) {
      case 'event':
        this.event = value;
        break;
      case 'data':
        this.data.push(value);
        break;
      case 'id':
        if (!value.includes('\u0000')) this.id = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.handlers.onRetry?.(Number(value));
        break;
      default:
      // Un champ inconnu est ignoré.
    }
  }

  private dispatch(): void {
    const { event, data } = this;
    this.event = '';
    this.data = [];
    // Sans données, rien n'est remis (le délai de reconnexion, donné seul à l'ouverture).
    if (data.length === 0) return;
    this.handlers.onEvent({ event: event || 'message', data: data.join('\n'), id: this.id });
  }
}

function nextLineEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (char === 10 || char === 13) return index;
  }
  return -1;
}

/** Ce que rend l'ouverture d'un flux. */
export type OpenedStream =
  /** Le flux est ouvert : son corps se lit au fil de l'eau. */
  | { readonly kind: 'stream'; readonly body: ReadableStream<Uint8Array> }
  /** Refusé pour de bon (introuvable, plus de session, pas de flux sur cette plateforme) : on n'y revient pas. */
  | { readonly kind: 'gone' }
  /**
   * Le jeton est refusé, alors que la session vient d'être renouvelée ou n'a pas pu l'être : on réessaie une
   * fois ; un second refus sans flux ouvert entre-temps arrête tout.
   */
  | { readonly kind: 'unauthorized' }
  /** Une panne passagère (pas de réseau, serveur occupé) : on réessaiera. */
  | { readonly kind: 'unavailable' };

export type EventStreamOptions = {
  /** Ouvre le flux. `signal` abandonne l'ouverture quand le flux est fermé entre-temps. */
  readonly open: (signal: AbortSignal) => Promise<OpenedStream>;
  readonly onEvent: (event: StreamEvent) => void;
  /**
   * Le flux s'est rouvert après une coupure. Le serveur ne rejoue rien : ce qu'il a annoncé entre-temps est
   * perdu, à l'appelant de relire ce qu'il suit.
   */
  readonly onReopen?: () => void;
  readonly timers?: Timers;
  /** Le délai avant de se reconnecter, tant que le serveur n'en a pas donné (son champ `retry`). */
  readonly retryMs?: number;
  /** Sans rien recevoir pendant ce délai, la connexion est tenue pour morte. */
  readonly idleTimeoutMs?: number;
};

/** Le délai de reconnexion d'Apex Brain, qu'il redonne à chaque ouverture. */
export const DEFAULT_RETRY_MS = 3_000;

/** Les bornes du délai de reconnexion, comme sur le client web : jamais en rafale, jamais plus d'une demi-minute. */
export const MIN_RETRY_MS = 1_000;
export const MAX_RETRY_MS = 30_000;

/** Apex Brain envoie un commentaire `ping` toutes les 25 secondes : deux de manqués, et la connexion est morte. */
export const IDLE_TIMEOUT_MS = 60_000;

/**
 * Suit un flux d'événements jusqu'à ce qu'on l'arrête : l'ouvre, lit ses événements, et le rouvre quand il se
 * coupe (durée maximale d'une réponse, proxy, réseau, redéploiement du serveur). Rend de quoi arrêter.
 *
 * - Un flux coupé se rouvre après le délai donné par le serveur (`retry`, 3 s). Tant que l'ouverture n'aboutit
 *   pas, l'attente double à chaque essai, jusqu'à 30 s ; elle repart du délai du serveur dès qu'un flux s'ouvre.
 * - Sans rien recevoir pendant une minute, la connexion est abandonnée et rouverte : un réseau qui change coupe
 *   parfois sans le dire.
 * - Un refus définitif (`gone`) arrête tout, comme un jeton refusé deux fois de suite (`unauthorized`) : inutile
 *   d'insister avec une session que le serveur n'accepte pas. Rien n'est jamais signalé à la personne : le flux
 *   n'apporte que de la promptitude, ce qu'il annonce se lit aussi sans lui.
 */
export function followEventStream(options: EventStreamOptions): () => void {
  const timers = options.timers ?? SYSTEM_TIMERS;
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  let retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  let closed = false;
  let opened = false;
  /** Les essais d'ouverture à la suite qui n'ont pas abouti. */
  let failures = 0;
  /** Le jeton a été refusé depuis la dernière ouverture aboutie. */
  let unauthorized = false;
  let waiting: unknown;
  let idle: unknown;
  let connection: { readonly abort: () => void } | null = null;

  const clearIdle = () => {
    if (idle !== undefined) timers.clearTimeout(idle);
    idle = undefined;
  };

  const reconnect = () => {
    if (closed) return;
    // Un flux qui s'est ouvert puis coupé se rouvre après le délai du serveur ; un essai resté sans flux attend
    // ce délai, puis le double à chaque nouvel essai.
    const delay = failures === 0 ? retryMs : Math.min(retryMs * 2 ** (failures - 1), MAX_RETRY_MS);
    waiting = timers.setTimeout(() => {
      waiting = undefined;
      void connect();
    }, delay);
  };

  const connect = async (): Promise<void> => {
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const current = {
      abort: () => {
        controller.abort();
        void reader?.cancel().catch(() => undefined);
      },
    };
    connection = current;
    /** Cette connexion n'est plus celle qu'on suit : le flux a été fermé, ou une autre l'a remplacée. */
    const abandoned = () => closed || connection !== current;

    let result: OpenedStream;
    try {
      result = await options.open(controller.signal);
    } catch {
      result = { kind: 'unavailable' };
    }
    if (abandoned()) {
      if (result.kind === 'stream') void result.body.cancel().catch(() => undefined);
      return;
    }
    if (result.kind === 'gone' || (result.kind === 'unauthorized' && unauthorized)) {
      connection = null;
      return;
    }
    if (result.kind !== 'stream') {
      connection = null;
      unauthorized ||= result.kind === 'unauthorized';
      failures += 1;
      reconnect();
      return;
    }

    failures = 0;
    unauthorized = false;
    const reopened = opened;
    opened = true;
    if (reopened) options.onReopen?.();

    const armIdle = () => {
      clearIdle();
      idle = timers.setTimeout(() => {
        idle = undefined;
        // Plus rien n'arrive : la connexion est abandonnée et rouverte, sans attendre qu'elle l'admette.
        current.abort();
        connection = null;
        reconnect();
      }, idleTimeoutMs);
    };
    const parser = new EventStreamParser({
      onEvent: (event) => {
        if (!abandoned()) options.onEvent(event);
      },
      onRetry: (ms) => {
        retryMs = Math.min(Math.max(ms, MIN_RETRY_MS), MAX_RETRY_MS);
      },
    });
    const decoder = new TextDecoder();
    reader = result.body.getReader();
    armIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || abandoned()) break;
        armIdle();
        parser.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Le flux s'est coupé (réseau, abandon), ou ce qu'il envoie n'est pas un flux d'événements : on le rouvre
      // plus bas.
    }
    if (connection !== current) return;
    // La connexion est fermée si elle ne l'est pas déjà (une ligne sans fin).
    current.abort();
    clearIdle();
    connection = null;
    reconnect();
  };

  void connect();

  return () => {
    if (closed) return;
    closed = true;
    if (waiting !== undefined) timers.clearTimeout(waiting);
    waiting = undefined;
    clearIdle();
    connection?.abort();
    connection = null;
  };
}
