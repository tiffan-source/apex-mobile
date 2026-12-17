import type { PreferenceTheme } from '@empreinte-studio/noyau';
import type {
  ConversationMessage,
  ToolCall,
  WorkflowActivity,
  WorkflowActivityStep,
  WorkflowState,
} from '@/domain/akari/assistant';
import type { ObjectivesSnapshot } from '@/domain/objectives/objective';
import { EMPTY_SNAPSHOT } from '@/domain/objectives/objective';
import type { AkariQuotaWindow } from '@/domain/akari/quota';
import { fail, ok, type Failure, type Result } from '@/domain/shared/result';
import type { Role, Session, User } from '@/domain/session/user';
import type { ObjectivesCache } from '@/application/objectives/objectives-cache';
import type {
  AssistantEvent,
  AssistantEventsListener,
  AssistantGateway,
  Conversation,
} from '@/application/ports/assistant-gateway';
import type { AuthGateway, Credentials, Registered, SignedIn } from '@/application/ports/auth-gateway';
import type {
  Announcer,
  Clock,
  PreferencesStore,
  StoredSession,
  TokenStore,
} from '@/application/ports/platform';
import { flush } from './in-memory-objectives-gateway';

/* Des doublures en mémoire pour les tests : elles suivent les règles de leurs adaptateurs. */

export class InMemoryCache implements ObjectivesCache {
  snapshot: ObjectivesSnapshot | undefined;

  constructor(initial?: ObjectivesSnapshot) {
    this.snapshot = initial;
  }

  read(): ObjectivesSnapshot | undefined {
    return this.snapshot;
  }

  update(change: (snapshot: ObjectivesSnapshot) => ObjectivesSnapshot): void {
    this.snapshot = change(this.snapshot ?? EMPTY_SNAPSHOT);
  }
}

export class RecordingAnnouncer implements Announcer {
  readonly said: { text: string; politeness: 'polite' | 'assertive' }[] = [];

  announce(text: string, politeness: 'polite' | 'assertive' = 'polite'): void {
    this.said.push({ text, politeness });
  }
}

export class FakeClock implements Clock {
  constructor(public time = Date.parse('2026-10-25T20:00:00.000Z')) {}

  now(): number {
    return this.time;
  }
}

export class InMemoryTokenStore implements TokenStore {
  constructor(public stored: StoredSession | null = null) {}

  async read(): Promise<StoredSession | null> {
    return this.stored;
  }

  async write(stored: StoredSession): Promise<void> {
    this.stored = stored;
  }

  async clear(): Promise<void> {
    this.stored = null;
  }
}

export class InMemoryPreferencesStore implements PreferencesStore {
  theme: PreferenceTheme | null = null;

  async readTheme(): Promise<PreferenceTheme | null> {
    return this.theme;
  }

  async writeTheme(theme: PreferenceTheme): Promise<void> {
    this.theme = theme;
  }
}

/** Une session qui expire dans une heure à partir de `now`. */
export function sessionFor(label: string, now: number, ttlMs = 60 * 60 * 1000): Session {
  return {
    accessToken: `acces-${label}`,
    refreshToken: `renouvellement-${label}`,
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
}

export const ALICE: User = {
  id: 'u-alice',
  name: 'Alice Martin',
  email: 'alice@apex.test',
  roles: ['standard'],
};

/** Le statut qu'Apex Brain rend avec chaque code d'erreur ; sans réponse (réseau, délai), aucun. */
const STATUS_OF_CODE: Readonly<Record<string, number>> = {
  INVALID_SESSION: 401,
  VALIDATION_ERROR: 400,
  FORBIDDEN: 403,
  AKARI_QUOTA_EXCEEDED: 403,
  WORKFLOW_BUSY: 409,
  NO_PENDING_PERMISSION: 409,
  TOO_MANY_REQUESTS: 429,
  UNKNOWN_ERROR: 500,
};

/** Le refus d'Apex Brain quand le quota d'Akari est épuisé : `403 AKARI_QUOTA_EXCEEDED`, avec son détail. */
export function quotaExceeded(quota: {
  readonly limit: number;
  readonly used?: number;
  readonly window: AkariQuotaWindow;
  readonly resetsAt?: string | null;
}): Failure {
  return {
    code: 'AKARI_QUOTA_EXCEEDED',
    message: `Akari message quota exceeded (${quota.used ?? quota.limit}/${quota.limit}, window ${quota.window})`,
    status: 403,
    details: {
      limit: quota.limit,
      used: quota.used ?? quota.limit,
      window: quota.window,
      resetsAt: quota.resetsAt ?? null,
    },
  };
}

/** L'authentification d'Apex Brain, en mémoire. */
export class InMemoryAuthGateway implements AuthGateway {
  readonly calls: string[] = [];
  /** Les jetons de renouvellement encore valables. */
  readonly validRefreshTokens = new Set<string>();
  /** Les jetons d'accès que le serveur accepte. */
  readonly validAccessTokens = new Set<string>();
  accounts = new Map<string, { password: string; user: User; confirmed: boolean }>();
  /** La personne de chaque jeton émis (d'accès ou de renouvellement), telle qu'elle était à l'émission. */
  private readonly owners = new Map<string, User>();
  /** Les rôles donnés depuis à une personne : ils entrent dans son prochain jeton. */
  private readonly granted = new Map<string, readonly Role[]>();
  private sequence = 0;
  private refreshFailure: string | null = null;

  constructor(private readonly clock: Clock) {}

  addAccount(email: string, password: string, user: User, confirmed = true): void {
    this.accounts.set(email, { password, user, confirmed });
  }

  /** Le prochain renouvellement échoue avec ce code (`NETWORK_UNREACHABLE`, `INVALID_SESSION`…). */
  failNextRefresh(code: string): void {
    this.refreshFailure = code;
  }

  /**
   * Change les rôles d'une personne, comme un admin dans Supabase. Apex Brain les lit dans le jeton : ils ne
   * comptent qu'à la prochaine connexion ou au prochain renouvellement de session.
   */
  setRoles(userId: string, roles: readonly Role[]): void {
    this.granted.set(userId, roles);
  }

  /** La personne telle que le serveur la décrit maintenant, avec ses rôles du moment. */
  private current(user: User): User {
    const roles = this.granted.get(user.id);
    return roles ? { ...user, roles } : user;
  }

  async register(credentials: Credentials): Promise<Result<Registered>> {
    this.calls.push('register');
    if (this.accounts.has(credentials.email))
      return fail({ code: 'USER_ALREADY_EXIST', message: 'exists', status: 409 });
    const user: User = {
      id: `u-${credentials.email}`,
      name: credentials.email,
      email: credentials.email,
      roles: ['standard'],
    };
    this.addAccount(credentials.email, credentials.password, user, false);
    return ok({ user, session: null });
  }

  async login(credentials: Credentials): Promise<Result<SignedIn>> {
    this.calls.push('login');
    const account = this.accounts.get(credentials.email);
    if (!account || account.password !== credentials.password)
      return fail({ code: 'INVALID_CREDENTIALS', message: 'bad', status: 401 });
    if (!account.confirmed) return fail({ code: 'EMAIL_NOT_CONFIRMED', message: 'confirm', status: 403 });
    const user = this.current(account.user);
    return ok({ user, session: this.issue(undefined, user) });
  }

  async refresh(refreshToken: string): Promise<Result<SignedIn>> {
    this.calls.push('refresh');
    if (this.refreshFailure) {
      const code = this.refreshFailure;
      this.refreshFailure = null;
      const status = STATUS_OF_CODE[code];
      return fail({ code, message: 'refresh refusé', ...(status ? { status } : {}) });
    }
    if (!this.validRefreshTokens.has(refreshToken))
      return fail({ code: 'INVALID_SESSION', message: 'gone', status: 401 });
    this.validRefreshTokens.delete(refreshToken);
    const user = this.current(this.owners.get(refreshToken) ?? ALICE);
    return ok({ user, session: this.issue(undefined, user) });
  }

  async logout(accessToken: string): Promise<Result<void>> {
    this.calls.push('logout');
    this.validAccessTokens.delete(accessToken);
    return ok(undefined);
  }

  async me(accessToken: string): Promise<Result<User>> {
    this.calls.push('me');
    if (!this.validAccessTokens.has(accessToken))
      return fail({ code: 'UNAUTHENTICATED', message: 'no', status: 401 });
    return ok(this.owners.get(accessToken) ?? ALICE);
  }

  /** Une session que ce serveur reconnaît, pour cette personne (Alice par défaut). */
  issue(ttlMs?: number, user: User = ALICE): Session {
    this.sequence += 1;
    const session = sessionFor(String(this.sequence), this.clock.now(), ttlMs);
    this.validAccessTokens.add(session.accessToken);
    this.validRefreshTokens.add(session.refreshToken);
    this.owners.set(session.accessToken, user);
    this.owners.set(session.refreshToken, user);
    return session;
  }
}

/** Akari, côté serveur, joué à la main : les tests décident de chaque état. */
export class ScriptedAssistantGateway implements AssistantGateway {
  readonly calls: string[] = [];
  conversation: ConversationMessage[] = [];
  state: WorkflowState;
  /** Les états à rendre aux prochaines lectures, dans l'ordre ; ensuite, `state`. */
  readonly upcoming: WorkflowState[] = [];
  /** Les prochaines lectures de l'état échouent avec ces codes, dans l'ordre. */
  readonly stateFailures: string[] = [];
  /** Le prochain envoi est refusé : par ce code, ou par ce refus entier (son statut, son détail). */
  nextSendFailure: string | Failure | null = null;
  /** La prochaine réponse à une demande d'accord est refusée par ce code. */
  nextPermissionFailure: string | null = null;
  /** Les lectures de l'état retenues : chacune rend l'état du moment où le serveur l'a traitée. */
  private heldStates: (() => void)[] | null = null;
  /** Les envois retenus (un message, une réponse à une demande d'accord), comme un serveur qui tarde à répondre. */
  private heldPosts: { promise: Promise<void>; release: () => void } | null = null;
  /** Les flux d'événements ouverts, par objectif. */
  private readonly streams = new Map<string, Set<AssistantEventsListener>>();
  /** Le nombre de flux ouverts depuis le début, par objectif. */
  readonly streamsOpened = new Map<string, number>();

  constructor(objectiveId = 'o1') {
    this.state = readyState(objectiveId);
  }

  async getConversation(objectiveId: string): Promise<Result<Conversation>> {
    this.calls.push(`conversation:${objectiveId}`);
    return ok({ id: `c-${objectiveId}`, messages: [...this.conversation] });
  }

  async getState(objectiveId: string): Promise<Result<WorkflowState>> {
    this.calls.push(`state:${objectiveId}`);
    const failure = this.stateFailures.shift();
    if (failure) {
      const status = STATUS_OF_CODE[failure];
      return fail({ code: failure, message: 'lecture refusée', ...(status ? { status } : {}) });
    }
    const next = this.upcoming.shift();
    if (next) this.state = next;
    const answer = this.state;
    if (this.heldStates) await new Promise<void>((resume) => this.heldStates?.push(resume));
    return ok(answer);
  }

  /** Les réponses aux lectures de l'état attendent `releaseStates()` (une réponse qui arrive en retard). */
  holdStates(): void {
    this.heldStates = [];
  }

  async releaseStates(): Promise<void> {
    const waiting = this.heldStates ?? [];
    this.heldStates = null;
    waiting.forEach((resume) => resume());
    await flush();
  }

  async sendMessage(objectiveId: string, message: string): Promise<Result<WorkflowState>> {
    this.calls.push(`send:${message}`);
    await this.heldPosts?.promise;
    if (this.nextSendFailure) {
      const refusal = this.nextSendFailure;
      this.nextSendFailure = null;
      return fail(
        typeof refusal === 'string'
          ? { code: refusal, message: 'refusé', status: STATUS_OF_CODE[refusal] ?? 409 }
          : refusal,
      );
    }
    this.state = processingState(objectiveId, 'saving-message');
    return ok(this.state);
  }

  /** Les prochains envois attendent `releasePosts()`. */
  holdPosts(): void {
    let release = () => {};
    const promise = new Promise<void>((resume) => (release = resume));
    this.heldPosts = { promise, release };
  }

  async releasePosts(): Promise<void> {
    this.heldPosts?.release();
    this.heldPosts = null;
    await flush();
  }

  async respondToPermission(
    objectiveId: string,
    granted: boolean,
    toolCallId?: string,
  ): Promise<Result<WorkflowState>> {
    this.calls.push(`permission:${granted}:${toolCallId ?? ''}`);
    await this.heldPosts?.promise;
    if (this.nextPermissionFailure) {
      const code = this.nextPermissionFailure;
      this.nextPermissionFailure = null;
      return fail({ code, message: 'refusé', status: STATUS_OF_CODE[code] ?? 409 });
    }
    this.state = processingState(objectiveId, granted ? 'writing' : 'reviewing');
    return ok(this.state);
  }

  followEvents(objectiveId: string, listener: AssistantEventsListener): () => void {
    const listeners = this.streams.get(objectiveId) ?? new Set();
    this.streams.set(objectiveId, listeners.add(listener));
    this.streamsOpened.set(objectiveId, (this.streamsOpened.get(objectiveId) ?? 0) + 1);
    return () => {
      listeners.delete(listener);
    };
  }

  /** Les flux ouverts sur cet objectif, à cet instant. */
  openStreams(objectiveId: string): number {
    return this.streams.get(objectiveId)?.size ?? 0;
  }

  /** Le serveur annonce un événement à ceux qui suivent cet objectif. */
  announce(objectiveId: string, event: AssistantEvent): void {
    for (const listener of [...(this.streams.get(objectiveId) ?? [])]) listener.onEvent(event);
  }

  /** Le flux de cet objectif s'est coupé, puis rouvert : rien de ce qui a été annoncé entre-temps n'est rejoué. */
  reopenStreams(objectiveId: string): void {
    for (const listener of [...(this.streams.get(objectiveId) ?? [])]) listener.onReopen?.();
  }
}

export function readyState(objectiveId: string, overrides: Partial<WorkflowState> = {}): WorkflowState {
  return {
    objectiveId,
    status: 'ready',
    activity: null,
    pendingToolCall: null,
    lastRegisteredMessage: null,
    lastError: null,
    ...overrides,
  };
}

/** Ce que fait Akari, comme Apex Brain le décrit : par défaut, au premier passage par l'IA, sans rien de fait avant. */
export function activityOf(
  step: WorkflowActivityStep,
  overrides: Partial<WorkflowActivity> = {},
): WorkflowActivity {
  return { step, elapsedMs: 0, round: 1, done: [], ...overrides };
}

export function processingState(
  objectiveId: string,
  step: WorkflowActivityStep,
  overrides: Partial<WorkflowActivity> = {},
): WorkflowState {
  return readyState(objectiveId, { status: 'processing', activity: activityOf(step, overrides) });
}

export function awaitingPermission(objectiveId: string, call: ToolCall): WorkflowState {
  return readyState(objectiveId, {
    status: 'awaiting-permission',
    activity: activityOf('awaiting-permission'),
    pendingToolCall: call,
  });
}
