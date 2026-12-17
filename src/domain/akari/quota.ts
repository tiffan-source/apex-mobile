import { compter } from '@empreinte-studio/noyau';
import { factsOf, type Failure } from '../shared/result';
import { NBSP, typeset } from '../shared/typography';

/*
 * Le quota d'Akari (ADR 0009 d'Apex Brain). Chaque rôle a droit à un nombre de réponses sur une fenêtre : depuis
 * toujours, par jour ou par mois, comptés en UTC. Aucune route ne donne ce qui reste : le client n'apprend la
 * limite qu'au refus de l'envoi (`403 AKARI_QUOTA_EXCEEDED`, avec son détail). Un compte dont aucun rôle n'ouvre
 * Akari reçoit `403 FORBIDDEN`.
 *
 * Akari le dit lui-même, dans le fil, et donne le moment du retour à l'heure de la personne : minuit UTC n'est
 * pas minuit chez elle. Le serveur reste seul juge : la zone de réponse ne se ferme pas, une règle peut changer
 * à tout instant.
 */

/** Le quota de la personne est épuisé. */
export const AKARI_QUOTA_EXCEEDED = 'AKARI_QUOTA_EXCEEDED';
/** Aucun de ses rôles n'ouvre Akari. */
export const AKARI_FORBIDDEN = 'FORBIDDEN';

/** La fenêtre de comptage : depuis toujours, depuis minuit UTC, depuis le 1er du mois à minuit UTC. */
export type AkariQuotaWindow = 'total' | 'day' | 'month';

const WINDOWS: readonly string[] = ['total', 'day', 'month'] satisfies readonly AkariQuotaWindow[];

/** Le quota épuisé, tel que le refus le détaille. */
export type AkariQuota = {
  /** Les réponses que la règle accorde dans la fenêtre. */
  readonly limit: number;
  /** Celles déjà comptées. */
  readonly used: number;
  readonly window: AkariQuotaWindow;
  /** L'instant où la fenêtre repart de zéro ; null pour `total`, qui ne repart jamais. */
  readonly resetsAt: Date | null;
};

/** Le compte de la personne ne permet pas à Akari de répondre : son quota est épuisé, ou aucun rôle ne l'ouvre. */
export function isAkariRefusal(failure: Failure): boolean {
  return failure.code === AKARI_QUOTA_EXCEEDED || failure.code === AKARI_FORBIDDEN;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** Le quota que détaille un refus ; null pour un autre code, ou si le détail manque ou ne se lit pas. */
export function akariQuotaOf(failure: Failure): AkariQuota | null {
  if (failure.code !== AKARI_QUOTA_EXCEEDED) return null;
  const facts = factsOf(failure);
  if (!facts) return null;
  const { limit, used, window, resetsAt } = facts;
  if (!isCount(limit) || !isCount(used)) return null;
  if (typeof window !== 'string' || !WINDOWS.includes(window)) return null;
  if (resetsAt !== null && typeof resetsAt !== 'string') return null;
  const reset = resetsAt === null ? null : new Date(resetsAt);
  if (reset && Number.isNaN(reset.getTime())) return null;
  return { limit, used, window: window as AkariQuotaWindow, resetsAt: reset };
}

/** Un instant, à l'heure de la personne. */
export type LocalMoment = {
  readonly year: number;
  /** De 0 (janvier) à 11. */
  readonly month: number;
  readonly day: number;
  readonly hours: number;
  readonly minutes: number;
};

/** Ce qui lit un instant à l'heure de la personne. */
export type LocalClock = (instant: Date) => LocalMoment;

/** L'heure de l'appareil. */
export const DEVICE_CLOCK: LocalClock = (instant) => ({
  year: instant.getFullYear(),
  month: instant.getMonth(),
  day: instant.getDate(),
  hours: instant.getHours(),
  minutes: instant.getMinutes(),
});

const MONTHS = [
  'janvier',
  'février',
  'mars',
  'avril',
  'mai',
  'juin',
  'juillet',
  'août',
  'septembre',
  'octobre',
  'novembre',
  'décembre',
] as const;

/** Le rang d'un jour du calendrier : deux jours qui se suivent diffèrent de 1, quel que soit le mois. */
const dayRank = (moment: LocalMoment) =>
  Math.round(Date.UTC(moment.year, moment.month, moment.day) / 86_400_000);

/** « 1 h », « 5 h 30 », « midi » ; vide à minuit, qui se dit autrement selon le jour. */
function hourOf(moment: LocalMoment): string {
  const { hours, minutes } = moment;
  if (hours === 0 && minutes === 0) return '';
  if (hours === 12 && minutes === 0) return 'midi';
  const minutesPart = minutes === 0 ? '' : `${NBSP}${String(minutes).padStart(2, '0')}`;
  return `${hours}${NBSP}h${minutesPart}`;
}

/**
 * Le moment du retour : « demain à 1 h », « aujourd'hui à 19 h », « à minuit », « le 1er janvier à 1 h ». Vide
 * quand la fenêtre ne repart jamais, ou qu'elle est déjà repartie.
 */
export function returnMoment(resetsAt: Date | null, now: Date, clock: LocalClock = DEVICE_CLOCK): string {
  if (!resetsAt || resetsAt.getTime() <= now.getTime()) return '';
  const moment = clock(resetsAt);
  const days = dayRank(moment) - dayRank(clock(now));
  const hour = hourOf(moment);
  if (days <= 0) return hour ? `aujourd'hui à ${hour}` : '';
  // Minuit, ce soir : le jour qui vient commence.
  if (days === 1) return hour ? `demain à ${hour}` : 'à minuit';
  const date = `le ${moment.day === 1 ? '1er' : moment.day} ${MONTHS[moment.month] ?? ''}`.trim();
  return hour ? `${date} à ${hour}` : date;
}

/** Ce que dit Akari quand le compte de la personne ne lui permet pas de répondre, sans dire pourquoi. */
export const AKARI_NOT_ALLOWED = "Ton compte ne me permet pas de te répondre pour l'instant.";

const PER_WINDOW: Readonly<Record<AkariQuotaWindow, string>> = {
  total: '',
  day: ' par jour',
  month: ' par mois',
};

/**
 * La réplique d'Akari quand un message est refusé parce que le compte ne lui permet pas de répondre (voix
 * d'Empreinte) :
 *
 * - `total` : « Ton compte me permet 3 réponses, et je te les ai données. » ;
 * - `day` : « Ton compte me permet 10 réponses par jour, et je te les ai données. Je te retrouve demain à 1 h. » ;
 * - `month` : « Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve le 1er janvier
 *   à 1 h. » ;
 * - aucun rôle n'ouvre Akari (`FORBIDDEN`), une limite à zéro, ou un détail qui ne se lit pas : « Ton compte ne me
 *   permet pas de te répondre pour l'instant. »
 */
export function quotaReply(
  failure: Failure,
  now: Date = new Date(),
  clock: LocalClock = DEVICE_CLOCK,
): string {
  const quota = akariQuotaOf(failure);
  if (!quota || quota.limit === 0) return typeset(AKARI_NOT_ALLOWED);
  const allowed = `Ton compte me permet ${compter(quota.limit, 'réponse')}${PER_WINDOW[quota.window]}`;
  const given = quota.limit === 1 ? "je te l'ai donnée" : 'je te les ai données';
  const back = returnMoment(quota.resetsAt, now, clock);
  return typeset(`${allowed}, et ${given}.${back ? ` Je te retrouve ${back}.` : ''}`);
}
