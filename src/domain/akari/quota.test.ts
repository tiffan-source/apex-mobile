import type { Failure } from '../shared/result';
import { NBSP } from '../shared/typography';
import { voiceIssues } from '../shared/voice';
import { sendRefusal, AKARI_TEXTS } from './conversation';
import {
  AKARI_NOT_ALLOWED,
  DEVICE_CLOCK,
  akariQuotaOf,
  isAkariRefusal,
  quotaReply,
  quotaReset,
  returnMoment,
  type LocalClock,
} from './quota';

/** Le refus d'Apex Brain, comme il arrive : `403`, un code, son détail. */
const refusal = (details?: unknown, code = 'AKARI_QUOTA_EXCEEDED'): Failure => ({
  code,
  message: 'technique',
  status: 403,
  ...(details === undefined ? {} : { details: details as Failure['details'] }),
});

/** L'heure d'un fuseau, quel que soit celui de la machine qui lance les tests. */
function clockOf(timeZone: string): LocalClock {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  return (instant) => {
    const part = (type: string) =>
      Number(format.formatToParts(instant).find((item) => item.type === type)?.value);
    return {
      year: part('year'),
      month: part('month') - 1,
      day: part('day'),
      hours: part('hour'),
      minutes: part('minute'),
    };
  };
}

const PARIS = clockOf('Europe/Paris');
const NEW_YORK = clockOf('America/New_York');
const LOME = clockOf('Africa/Lome');
const KOLKATA = clockOf('Asia/Kolkata');
const AUCKLAND = clockOf('Pacific/Auckland');

/** Le 17 décembre 2026 à 10 h 19, à Paris. */
const NOW = new Date('2026-12-17T09:19:00.000Z');
const TOMORROW_UTC = '2026-12-18T00:00:00.000Z';
const NEXT_MONTH_UTC = '2027-01-01T00:00:00.000Z';

describe("le quota d'Akari", () => {
  it('lit le détail du refus', () => {
    expect(akariQuotaOf(refusal({ limit: 3, used: 3, window: 'total', resetsAt: null }))).toEqual({
      limit: 3,
      used: 3,
      window: 'total',
      resetsAt: null,
    });
    expect(akariQuotaOf(refusal({ limit: 10, used: 12, window: 'month', resetsAt: NEXT_MONTH_UTC }))).toEqual(
      { limit: 10, used: 12, window: 'month', resetsAt: new Date(NEXT_MONTH_UTC) },
    );
  });

  it.each([
    ['sans détail', undefined],
    ['des champs refusés à la place', [{ path: 'message', message: 'Too big' }]],
    ['une limite en texte', { limit: '3', used: 3, window: 'total', resetsAt: null }],
    ['une limite négative', { limit: -1, used: 0, window: 'total', resetsAt: null }],
    ['une limite à virgule', { limit: 2.5, used: 2, window: 'total', resetsAt: null }],
    ['sans compte', { limit: 3, window: 'total', resetsAt: null }],
    ['une fenêtre inconnue', { limit: 3, used: 3, window: 'week', resetsAt: null }],
  ])('ne devine rien : %s', (_cas, details) => {
    expect(akariQuotaOf(refusal(details))).toBeNull();
    expect(quotaReply(refusal(details), NOW, PARIS)).toBe(AKARI_NOT_ALLOWED);
  });

  it.each([
    ['absente', { limit: 3, used: 3, window: 'day' }],
    ['illisible', { limit: 3, used: 3, window: 'day', resetsAt: 'demain' }],
    ["d'un autre type", { limit: 3, used: 3, window: 'day', resetsAt: 1_797_552_000_000 }],
  ])('une date de retour %s ne retire que le retour : la limite se lit', (_cas, details) => {
    expect(akariQuotaOf(refusal(details))).toEqual({ limit: 3, used: 3, window: 'day', resetsAt: null });
    expect(quotaReply(refusal(details), NOW, PARIS)).toBe(
      'Ton compte me permet 3 réponses par jour, et je te les ai données.',
    );
  });

  it("ne lit le quota que d'un refus de quota", () => {
    const details = { limit: 3, used: 3, window: 'total', resetsAt: null };
    expect(akariQuotaOf(refusal(details, 'FORBIDDEN'))).toBeNull();
    expect(akariQuotaOf(refusal(details, 'WORKFLOW_BUSY'))).toBeNull();
    expect(isAkariRefusal(refusal(details))).toBe(true);
    expect(isAkariRefusal(refusal(undefined, 'FORBIDDEN'))).toBe(true);
    expect(isAkariRefusal(refusal(undefined, 'WORKFLOW_BUSY'))).toBe(false);
  });
});

describe('ce que dit Akari quand le compte ne lui permet pas de répondre', () => {
  it('une fenêtre « total » : la limite, sans retour', () => {
    expect(quotaReply(refusal({ limit: 3, used: 3, window: 'total', resetsAt: null }), NOW, PARIS)).toBe(
      'Ton compte me permet 3 réponses, et je te les ai données.',
    );
  });

  it('une seule réponse : au singulier', () => {
    expect(quotaReply(refusal({ limit: 1, used: 1, window: 'total', resetsAt: null }), NOW, PARIS)).toBe(
      "Ton compte me permet 1 réponse, et je te l'ai donnée.",
    );
  });

  it('une fenêtre « day » : le retour à l’heure de la personne, pas à minuit UTC', () => {
    const exceeded = refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC });
    expect(quotaReply(exceeded, NOW, PARIS)).toBe(
      `Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve demain à 1${NBSP}h.`,
    );
    // À New York, minuit UTC tombe le jour même, à 19 h.
    expect(quotaReply(exceeded, NOW, NEW_YORK)).toBe(
      `Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve aujourd'hui à 19${NBSP}h.`,
    );
    // À Lomé, l'heure est celle d'UTC.
    expect(quotaReply(exceeded, NOW, LOME)).toBe(
      'Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve demain à minuit.',
    );
    // Un fuseau à la demi-heure.
    expect(quotaReply(exceeded, NOW, KOLKATA)).toBe(
      `Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve demain à 5${NBSP}h${NBSP}30.`,
    );
  });

  it('une fenêtre « month » : le jour et l’heure du retour', () => {
    const exceeded = refusal({ limit: 50, used: 50, window: 'month', resetsAt: NEXT_MONTH_UTC });
    expect(quotaReply(exceeded, NOW, PARIS)).toBe(
      `Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve le 1er janvier à 1${NBSP}h.`,
    );
    // À New York, le mois d'UTC change le 31 au soir.
    expect(quotaReply(exceeded, NOW, NEW_YORK)).toBe(
      `Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve le 31 décembre à 19${NBSP}h.`,
    );
    expect(quotaReply(exceeded, NOW, LOME)).toBe(
      'Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve le 1er janvier à minuit.',
    );
  });

  it('la veille du retour, le mois se dit « demain »', () => {
    const exceeded = refusal({ limit: 50, used: 50, window: 'month', resetsAt: NEXT_MONTH_UTC });
    const newYearsEve = new Date('2026-12-31T15:00:00.000Z');
    expect(quotaReply(exceeded, newYearsEve, PARIS)).toBe(
      `Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve demain à 1${NBSP}h.`,
    );
  });

  it('dit « midi » à midi', () => {
    // En été austral, minuit UTC tombe à 13 h à Auckland ; en hiver, à midi.
    expect(
      returnMoment(new Date('2026-07-02T00:00:00.000Z'), new Date('2026-07-01T02:00:00.000Z'), AUCKLAND),
    ).toBe('demain à midi');
    expect(returnMoment(new Date(TOMORROW_UTC), NOW, AUCKLAND)).toBe(`demain à 13${NBSP}h`);
  });

  it('ne promet pas un retour déjà passé, ni un retour qui ne vient jamais', () => {
    const passed = refusal({ limit: 10, used: 10, window: 'day', resetsAt: '2026-12-17T00:00:00.000Z' });
    expect(quotaReset(akariQuotaOf(passed), NOW)).toBeNull();
    expect(quotaReply(passed, NOW, PARIS)).toBe(
      'Ton compte me permet 10 réponses par jour, et je te les ai données.',
    );
    // À l'instant même où il se relève, il n'y a plus rien à attendre.
    const now = refusal({ limit: 10, used: 10, window: 'day', resetsAt: NOW.toISOString() });
    expect(quotaReset(akariQuotaOf(now), NOW)).toBeNull();
    // « Au total » ne se relève pas, même si le serveur rendait une date.
    const total = refusal({ limit: 3, used: 3, window: 'total', resetsAt: TOMORROW_UTC });
    expect(quotaReset(akariQuotaOf(total), NOW)).toBeNull();
    expect(quotaReply(total, NOW, PARIS)).toBe('Ton compte me permet 3 réponses, et je te les ai données.');
    expect(quotaReset(null, NOW)).toBeNull();
  });

  it('donne l’instant où le quota se relève, quand il est à venir', () => {
    const day = refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC });
    expect(quotaReset(akariQuotaOf(day), NOW)).toEqual(new Date(TOMORROW_UTC));
    const month = refusal({ limit: 50, used: 50, window: 'month', resetsAt: NEXT_MONTH_UTC });
    expect(quotaReset(akariQuotaOf(month), NOW)).toEqual(new Date(NEXT_MONTH_UTC));
  });

  it('dit le jour même « aujourd’hui », à toute heure', () => {
    expect(returnMoment(new Date('2026-12-17T15:00:00.000Z'), NOW, PARIS)).toBe(`aujourd'hui à 16${NBSP}h`);
    expect(returnMoment(new Date('2026-12-17T11:00:00.000Z'), NOW, PARIS)).toBe("aujourd'hui à midi");
    expect(returnMoment(new Date('2026-12-17T10:05:00.000Z'), NOW, PARIS)).toBe(
      `aujourd'hui à 11${NBSP}h${NBSP}05`,
    );
  });

  it('sans droit, ou avec une limite à zéro : la phrase qui ne promet rien', () => {
    expect(quotaReply(refusal(undefined, 'FORBIDDEN'), NOW, PARIS)).toBe(AKARI_NOT_ALLOWED);
    expect(
      quotaReply(refusal({ limit: 0, used: 0, window: 'day', resetsAt: TOMORROW_UTC }), NOW, PARIS),
    ).toBe(AKARI_NOT_ALLOWED);
  });

  it("lit l'heure de l'appareil par défaut", () => {
    const instant = new Date(2026, 11, 18, 1, 0);
    expect(DEVICE_CLOCK(instant)).toEqual({ year: 2026, month: 11, day: 18, hours: 1, minutes: 0 });
    expect(returnMoment(instant, new Date(2026, 11, 17, 10, 19))).toBe(`demain à 1${NBSP}h`);
  });

  it('parle comme Empreinte', () => {
    const phrases = [
      quotaReply(refusal({ limit: 3, used: 3, window: 'total', resetsAt: null }), NOW, PARIS),
      quotaReply(refusal({ limit: 1, used: 1, window: 'total', resetsAt: null }), NOW, PARIS),
      quotaReply(refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC }), NOW, PARIS),
      quotaReply(refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC }), NOW, NEW_YORK),
      quotaReply(refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC }), NOW, LOME),
      quotaReply(refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC }), NOW, KOLKATA),
      quotaReply(refusal({ limit: 50, used: 50, window: 'month', resetsAt: NEXT_MONTH_UTC }), NOW, PARIS),
      quotaReply(refusal({ limit: 50, used: 50, window: 'month', resetsAt: NEXT_MONTH_UTC }), NOW, LOME),
      AKARI_NOT_ALLOWED,
    ];
    for (const phrase of phrases) expect(voiceIssues(phrase)).toEqual([]);
  });
});

describe('un message refusé', () => {
  it('le quota et le droit : une réplique d’Akari, dans le fil', () => {
    expect(sendRefusal(refusal({ limit: 3, used: 3, window: 'total', resetsAt: null }), NOW, PARIS)).toEqual({
      kind: 'reply',
      text: 'Ton compte me permet 3 réponses, et je te les ai données.',
      until: null,
    });
    expect(sendRefusal(refusal(undefined, 'FORBIDDEN'), NOW, PARIS)).toEqual({
      kind: 'reply',
      text: AKARI_NOT_ALLOWED,
      until: null,
    });
  });

  it('un quota qui se relève : la réplique sait jusqu’à quand elle vaut', () => {
    expect(
      sendRefusal(refusal({ limit: 10, used: 10, window: 'day', resetsAt: TOMORROW_UTC }), NOW, PARIS),
    ).toEqual({
      kind: 'reply',
      text: `Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve demain à 1${NBSP}h.`,
      until: new Date(TOMORROW_UTC),
    });
    // Une limite à zéro ferme Akari sans le dire en chiffres, mais elle se relève aussi : la réplique s'en ira.
    expect(
      sendRefusal(refusal({ limit: 0, used: 0, window: 'day', resetsAt: TOMORROW_UTC }), NOW, PARIS),
    ).toEqual({ kind: 'reply', text: AKARI_NOT_ALLOWED, until: new Date(TOMORROW_UTC) });
  });

  it.each([
    ['WORKFLOW_BUSY', AKARI_TEXTS.busy],
    ['VALIDATION_ERROR', AKARI_TEXTS.messageTooLong],
    ['PAYLOAD_TOO_LARGE', AKARI_TEXTS.messageTooLong],
    ['TOO_MANY_REQUESTS', AKARI_TEXTS.tooManyMessages],
    ['NETWORK_UNREACHABLE', AKARI_TEXTS.startConversation],
    ['UNKNOWN_ERROR', AKARI_TEXTS.startConversation],
  ])('%s : un signalement, avec sa raison', (code, text) => {
    expect(sendRefusal({ code, message: 'technique' })).toEqual({ kind: 'report', text });
  });
});
