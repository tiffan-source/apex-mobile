import type { WorkflowState } from '@/domain/akari/assistant';
import { isAkariRefusal } from '@/domain/akari/quota';
import { sameRoles, type User } from '@/domain/session/user';
import type { Result } from '@/domain/shared/result';
import type { AssistantEventsListener, AssistantGateway, Conversation } from '../ports/assistant-gateway';

/** Ce que la passerelle demande à la session : la personne, et un renouvellement pour lire ses rôles du moment. */
export type RolesSource = {
  readonly user: User | null;
  renew(): Promise<User | null>;
};

/**
 * Akari, avec des rôles à jour. Apex Brain lit les rôles dans le jeton d'accès : un compte passé premium garde
 * son ancien jeton, et son quota de compte standard, jusqu'au renouvellement de la session (une heure au plus).
 *
 * Quand un message est refusé parce que le compte ne permet pas à Akari de répondre (quota épuisé, aucun droit),
 * la session est donc renouvelée une fois. Si les rôles ont changé, le message repart seul, une seule fois : la
 * personne n'a ni à se reconnecter, ni à le renvoyer. Sinon, le refus est rendu tel quel.
 */
export class FreshRolesAssistant implements AssistantGateway {
  constructor(
    private readonly assistant: AssistantGateway,
    private readonly session: RolesSource,
  ) {}

  getConversation(objectiveId: string): Promise<Result<Conversation>> {
    return this.assistant.getConversation(objectiveId);
  }

  getState(objectiveId: string): Promise<Result<WorkflowState>> {
    return this.assistant.getState(objectiveId);
  }

  async sendMessage(objectiveId: string, message: string): Promise<Result<WorkflowState>> {
    // Les rôles avec lesquels le message part : ceux du jeton en cours.
    const before = this.session.user;
    const refused = await this.assistant.sendMessage(objectiveId, message);
    if (refused.success || !isAkariRefusal(refused.error)) return refused;
    const after = await this.session.renew();
    // Rien de neuf, ou plus la même personne : le refus tient.
    if (!before || !after || after.id !== before.id || sameRoles(before.roles, after.roles)) return refused;
    return this.assistant.sendMessage(objectiveId, message);
  }

  respondToPermission(
    objectiveId: string,
    granted: boolean,
    toolCallId?: string,
  ): Promise<Result<WorkflowState>> {
    return this.assistant.respondToPermission(objectiveId, granted, toolCallId);
  }

  followEvents(objectiveId: string, listener: AssistantEventsListener): () => void {
    return this.assistant.followEvents(objectiveId, listener);
  }
}
