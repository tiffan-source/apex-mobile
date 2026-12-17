import type { ConversationMessage, WorkflowState } from '@/domain/akari/assistant';
import type { Result } from '@/domain/shared/result';

/*
 * Akari, côté Apex Brain : la conversation d'un objectif et son workflow (XState, sur le serveur). Pendant un
 * tour, le client interroge l'état (Apex : chaque seconde) jusqu'au repos ou à une demande d'accord : lui seul
 * dit les étapes du tour, la demande d'accord et les pannes. Un flux (SSE) annonce en plus la réponse d'Akari,
 * sans attendre l'interrogation suivante ; il ne porte pas l'état (ADR 0010 d'Apex Brain).
 */

export type Conversation = {
  readonly id: string;
  /** Dans l'ordre chronologique. */
  readonly messages: readonly ConversationMessage[];
};

/** Ce que le flux d'un objectif annonce. Un événement que ce client ne connaît pas n'arrive pas jusqu'ici. */
export type AssistantEvent = {
  /** Akari a répondu : sa réponse est écrite, et l'état, déjà à jour, peut être relu aussitôt. */
  readonly type: 'turn.succeeded';
  readonly replyMessageId: string;
};

export type AssistantEventsListener = {
  readonly onEvent: (event: AssistantEvent) => void;
  /**
   * Le flux s'est rouvert après une coupure. Le serveur ne rejoue rien : ce qu'il a annoncé entre-temps est
   * perdu, l'état est à relire.
   */
  readonly onReopen?: () => void;
};

export interface AssistantGateway {
  /** `GET /v2/objectives/{id}/conversation` : seul un objectif racine a une conversation. */
  getConversation(objectiveId: string): Promise<Result<Conversation>>;
  /** `GET /v2/objectives/{id}/assistant` : l'état du workflow ; un tour interrompu reprend. */
  getState(objectiveId: string): Promise<Result<WorkflowState>>;
  /** `POST /v2/objectives/{id}/assistant/messages` : le tour démarre, la réponse arrive par l'état. */
  sendMessage(objectiveId: string, message: string): Promise<Result<WorkflowState>>;
  /** `POST /v2/objectives/{id}/assistant/permission` : accepter ou refuser l'outil qui attend. */
  respondToPermission(
    objectiveId: string,
    granted: boolean,
    toolCallId?: string,
  ): Promise<Result<WorkflowState>>;
  /**
   * `GET /v2/objectives/{id}/assistant/events` (SSE) : suit ce que le serveur annonce pour cet objectif, jusqu'à
   * ce qu'on arrête. Le flux se rouvre seul quand il se coupe, et s'arrête de lui-même quand il est refusé pour
   * de bon (objectif introuvable, plus de session). Ses soucis ne remontent jamais : il n'apporte que de la
   * promptitude, tout ce qu'il annonce se lit aussi par l'état. Rend de quoi arrêter.
   */
  followEvents(objectiveId: string, listener: AssistantEventsListener): () => void;
}
