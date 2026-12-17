import type { Timers } from '@/application/ports/platform';

/* De quoi jouer un flux d'événements du serveur dans un test : un flux écrit à la main, des minuteries qu'on avance. */

/** Laisse passer les promesses en attente (une lecture de flux en traverse plusieurs). */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
}

/** Des minuteries que le test fait avancer. */
export class ManualTimers implements Timers {
  now = 0;
  private sequence = 0;
  private readonly pending = new Map<number, { readonly at: number; readonly callback: () => void }>();

  setTimeout(callback: () => void, ms: number): unknown {
    this.sequence += 1;
    this.pending.set(this.sequence, { at: this.now + ms, callback });
    return this.sequence;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** Les délais des minuteries en attente, du plus proche au plus lointain. */
  get delays(): number[] {
    return [...this.pending.values()].map(({ at }) => at - this.now).sort((a, b) => a - b);
  }

  /** Avance le temps, en déclenchant dans l'ordre les minuteries qui arrivent à échéance. */
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort(([, a], [, b]) => a.at - b.at)[0];
      if (!due) break;
      const [handle, timer] = due;
      this.pending.delete(handle);
      this.now = timer.at;
      timer.callback();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

/** Un flux que le test écrit morceau par morceau, comme un serveur qui garde la connexion ouverte. */
export function writableStream() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start: (created) => {
      controller = created;
    },
    cancel: () => {
      state.cancelled = true;
    },
  });
  const encoder = new TextEncoder();
  return {
    body,
    /** Vrai quand le lecteur a abandonné le flux. */
    state,
    send: async (text: string) => {
      controller?.enqueue(encoder.encode(text));
      await settle();
    },
    sendBytes: async (bytes: Uint8Array) => {
      controller?.enqueue(bytes);
      await settle();
    },
    /** Le serveur ferme le flux. */
    end: async () => {
      controller?.close();
      await settle();
    },
    /** La connexion se coupe en pleine lecture. */
    fail: async () => {
      controller?.error(new Error('connexion coupée'));
      await settle();
    },
  };
}

/** Ce que le serveur d'Apex Brain écrit sur le flux de l'assistant : l'ouverture, une réponse d'Akari, un ping. */
export const SSE_OPENING = ': open\nretry: 3000\n\n';
export const SSE_PING = ': ping\n\n';
export const sseTurnSucceeded = (replyMessageId: string, id = `evt-${replyMessageId}`) =>
  `event: turn.succeeded\nid: ${id}\ndata: ${JSON.stringify({ replyMessageId })}\n\n`;
