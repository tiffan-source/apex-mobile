/*
 * La personne connectée, telle qu'Apex Brain la décrit (`GET /v2/auth/me`) : son id, son nom d'affichage
 * (à défaut son adresse e-mail), son adresse et ses rôles.
 *
 * Les rôles (ADR 0008 d'Apex Brain) : tout compte reçoit `standard`, `premium` et `admin` se donnent à la main.
 * Le serveur les lit dans le jeton d'accès : un rôle donné ou retiré compte au renouvellement suivant de la
 * session. Le client les montre ; il ne ferme aucun écran d'après eux, le serveur reste seul juge.
 */

/** Les rôles connus, du plus courant au plus élevé. */
export const ROLES = ['standard', 'premium', 'admin'] as const;

export type Role = (typeof ROLES)[number];

export type User = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  /** Vide pour un compte à qui on a retiré ses rôles, ou une session retenue avant qu'ils existent. */
  readonly roles: readonly Role[];
};

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * Les rôles d'une valeur venue de l'extérieur (une réponse du serveur, le coffre de l'appareil) : ce qui n'est pas
 * un rôle connu de ce client est ignoré, et chaque rôle n'est gardé qu'une fois, dans l'ordre de `ROLES`.
 */
export function parseRoles(value: unknown): Role[] {
  if (!Array.isArray(value)) return [];
  const found = new Set((value as unknown[]).filter(isRole));
  return ROLES.filter((role) => found.has(role));
}

/** Vrai si la personne a ce rôle. */
export function hasRole(user: Pick<User, 'roles'> | null | undefined, role: Role): boolean {
  return !!user && user.roles.includes(role);
}

/** Le rôle le plus élevé de la personne : celui qui nomme son compte. null sans rôle. */
export function highestRole(user: Pick<User, 'roles'> | null | undefined): Role | null {
  return [...ROLES].reverse().find((role) => hasRole(user, role)) ?? null;
}

/** Vrai si les deux listes portent les mêmes rôles, dans n'importe quel ordre. */
export function sameRoles(a: readonly Role[], b: readonly Role[]): boolean {
  return ROLES.every((role) => a.includes(role) === b.includes(role));
}

/** La session ouverte : le jeton d'accès, celui qui le renouvelle, et son échéance (instant ISO 8601). */
export type Session = {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: string;
};

/** Le nom de la personne, sinon son adresse. */
export function identityOf(user: User | null | undefined): string {
  return (user?.name ?? '').trim() || (user?.email ?? '').trim();
}

/** Vrai si la session expire dans moins de `marginMs` (ou a déjà expiré). */
export function expiresSoon(session: Session, now: number, marginMs: number): boolean {
  const expiresAt = Date.parse(session.expiresAt);
  return Number.isNaN(expiresAt) || expiresAt - now <= marginMs;
}
