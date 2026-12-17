import type { WorkflowState } from '@/domain/akari/assistant';
import type { Result } from '@/domain/shared/result';
import type {
  AssistantEvent,
  AssistantEventsListener,
  AssistantGateway,
  Conversation,
} from '@/application/ports/assistant-gateway';
import type { Timers } from '@/application/ports/platform';
import { mapResult, openStream, type ApexClient } from '../http/apex-client';
import { followEventStream, type StreamEvent } from '../http/event-stream';
import type { paths } from './schema';

type WorkflowStateDto =
  paths['/v2/objectives/{objectiveId}/assistant']['get']['responses'][200]['content']['application/json'];

/** L'état d'un workflow tel que le domaine le lit. */
function toWorkflowState(dto: WorkflowStateDto): WorkflowState {
  return {
    objectiveId: dto.objectiveId,
    status: dto.status,
    activity: dto.activity
      ? {
          step: dto.activity.step,
          elapsedMs: dto.activity.elapsedMs,
          round: dto.activity.round,
          done: dto.activity.done,
        }
      : null,
    pendingToolCall: dto.pendingToolCall
      ? {
          id: dto.pendingToolCall.id,
          name: dto.pendingToolCall.name,
          arguments: dto.pendingToolCall.arguments,
        }
      : null,
    lastRegisteredMessage: dto.lastRegisteredMessage
      ? {
          id: dto.lastRegisteredMessage.id,
          sender: dto.lastRegisteredMessage.sender,
          content: dto.lastRegisteredMessage.content,
          createdAt: dto.lastRegisteredMessage.createdAt,
        }
      : null,
    lastError: dto.lastError,
  };
}

/**
 * Un événement du flux tel que l'application le lit. Seul `turn.succeeded` est connu : un autre type, ou des
 * données qui ne se lisent pas, sont ignorés sans panne (le serveur en annoncera d'autres un jour).
 */
export function toAssistantEvent(event: StreamEvent): AssistantEvent | null {
  if (event.event !== 'turn.succeeded') return null;
  try {
    const data = JSON.parse(event.data) as { replyMessageId?: unknown } | null;
    return typeof data?.replyMessageId === 'string'
      ? { type: 'turn.succeeded', replyMessageId: data.replyMessageId }
      : null;
  } catch {
    return null;
  }
}

/** La conversation et le workflow d'Akari, par l'API d'Apex Brain. */
export class HttpAssistantGateway implements AssistantGateway {
  /**
   * `streams` ouvre le flux d'événements : un client dont le `fetch` lit la réponse au fil de l'eau (celui de la
   * plateforme, par défaut, le fait sur un téléphone comme dans un navigateur). Il porte la session comme l'autre :
   * le jeton de la personne, renouvelé après un `401`.
   */
  constructor(
    private readonly client: ApexClient,
    private readonly streams: { readonly client?: ApexClient; readonly timers?: Timers } = {},
  ) {}

  getConversation(objectiveId: string): Promise<Result<Conversation>> {
    return mapResult(
      this.client.GET('/v2/objectives/{objectiveId}/conversation', { params: { path: { objectiveId } } }),
      (data) => ({
        id: data.id,
        messages: data.messages.map((message) => ({
          id: message.id,
          sender: message.sender,
          content: message.content,
          createdAt: message.createdAt,
        })),
      }),
    );
  }

  getState(objectiveId: string): Promise<Result<WorkflowState>> {
    return mapResult(
      this.client.GET('/v2/objectives/{objectiveId}/assistant', { params: { path: { objectiveId } } }),
      toWorkflowState,
    );
  }

  sendMessage(objectiveId: string, message: string): Promise<Result<WorkflowState>> {
    return mapResult(
      this.client.POST('/v2/objectives/{objectiveId}/assistant/messages', {
        params: { path: { objectiveId } },
        body: { message },
      }),
      toWorkflowState,
    );
  }

  respondToPermission(
    objectiveId: string,
    granted: boolean,
    toolCallId?: string,
  ): Promise<Result<WorkflowState>> {
    return mapResult(
      this.client.POST('/v2/objectives/{objectiveId}/assistant/permission', {
        params: { path: { objectiveId } },
        body: { granted, ...(toolCallId ? { toolCallId } : {}) },
      }),
      toWorkflowState,
    );
  }

  followEvents(objectiveId: string, listener: AssistantEventsListener): () => void {
    const client = this.streams.client ?? this.client;
    return followEventStream({
      open: (signal) =>
        openStream(
          client.GET('/v2/objectives/{objectiveId}/assistant/events', {
            params: { path: { objectiveId } },
            headers: { Accept: 'text/event-stream' },
            parseAs: 'stream',
            signal,
          }),
        ),
      onEvent: (event) => {
        const known = toAssistantEvent(event);
        if (known) listener.onEvent(known);
      },
      ...(listener.onReopen ? { onReopen: listener.onReopen } : {}),
      ...(this.streams.timers ? { timers: this.streams.timers } : {}),
    });
  }
}
