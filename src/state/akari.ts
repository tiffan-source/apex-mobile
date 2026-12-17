import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  isWriteTool,
  permissionRequestOf,
  type PermissionRequest,
  type WorkflowActivity,
  type WorkflowState,
  type WorkflowStatus,
} from '@/domain/akari/assistant';
import {
  AKARI_TEXTS,
  isPendingMessage,
  pendingMessage,
  sendRefusal,
  toThreadMessages,
  upsertRegisteredMessage,
  type ThreadMessage,
} from '@/domain/akari/conversation';
import { unwrap } from '@/domain/shared/result';
import { AKARI_POLL_INTERVAL_MS } from '@/application/akari/akari-writes';
import { useAnnouncements } from './announcements';
import { useAppActive } from './app-active';
import { queryKeys } from './query-keys';
import { useServices } from './services';
import { useCurrentUser } from './session';

/*
 * La conversation avec Akari sur un objectif : son historique, l'état de son workflow (interrogé chaque seconde
 * pendant un tour, comme le client web), l'envoi d'un message et la réponse à une demande d'accord.
 *
 * L'état que rend un envoi ou une réponse est le plus récent : une lecture de l'état partie avant lui est
 * abandonnée, et l'état n'est pas interrogé tant qu'un envoi est en route (une lecture traitée avant lui
 * ramènerait l'état d'avant : la demande d'accord reviendrait, ou le tour semblerait fini).
 *
 * Tant que l'écran est affiché et l'application au premier plan, il suit aussi le flux de l'assistant
 * (`followEvents`), comme le client web : la réponse d'Akari est lue dès qu'elle est annoncée, et un tour joué
 * ailleurs (le web, un autre appareil) arrive ici, avec ce qu'Akari y a ajouté. Le flux annonce la réponse, pas
 * l'état : ce que fait Akari, une demande d'accord et une panne ne se lisent qu'en l'interrogeant. C'est un
 * confort : sans lui, tout marche comme avant, et ses soucis ne sont jamais signalés.
 */

/**
 * Le plus long délai qu'un minuteur sait attendre (2^31 - 1 ms, près de 25 jours) : au-delà, il partirait tout de
 * suite. Un quota qui se relève plus tard est regardé au retour de l'application au premier plan.
 */
export const LONGEST_TIMER_DELAY_MS = 2_147_483_647;

export type AkariConversation = {
  readonly messages: readonly ThreadMessage[];
  /** L'historique est là (ou n'a pas pu l'être) : une conversation vide est alors vraiment vide. */
  readonly historyLoaded: boolean;
  readonly historyFailed: boolean;
  /** Akari écoute : l'historique est là et le workflow attend un nouveau message. */
  readonly ready: boolean;
  /** Un tour est en cours. */
  readonly processing: boolean;
  /** Ce que fait Akari pendant le tour en cours. */
  readonly activity: WorkflowActivity | null | undefined;
  /** Ce qu'Akari demande la permission d'ajouter, ou null. */
  readonly permission: PermissionRequest | null;
  /** Le dernier tour a été interrompu (IA indisponible…) : la personne peut renvoyer son message. */
  readonly interrupted: boolean;
  /**
   * Ce que dit Akari quand le compte ne lui permet pas de répondre (quota épuisé, aucun droit) : une réplique du
   * fil, qui s'en va au prochain message accepté ou quand le quota se relève. Le serveur reste seul juge :
   * l'envoi n'est jamais fermé d'ici.
   */
  readonly quota: string | null;
  /** Envoie un message ; vrai s'il est parti. Refusé, il revient dans la zone de réponse. */
  readonly send: (text: string) => Promise<boolean>;
  /** Accepte ou refuse ce qu'Akari propose. */
  readonly respond: (granted: boolean) => Promise<void>;
  readonly reload: () => void;
};

export function useAkari(objectiveId: string, enabled: boolean): AkariConversation {
  const { assistant, akariWrites, session } = useServices();
  const announcements = useAnnouncements();
  const user = useCurrentUser();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const messagesKey = useMemo(() => queryKeys.akariMessages(userId, objectiveId), [userId, objectiveId]);
  const stateKey = useMemo(() => queryKeys.akariState(userId, objectiveId), [userId, objectiveId]);
  const sequence = useRef(0);
  /** Les envois et réponses en route : l'état n'est pas interrogé pendant ce temps. */
  const sending = useRef(0);
  /** La réplique d'Akari sur le quota, la conversation où elle a été dite, et l'instant où le quota se relève. */
  const [refused, setRefused] = useState<{
    readonly key: string;
    readonly text: string;
    readonly until: Date | null;
  } | null>(null);
  const conversationKey = `${userId ?? ''}/${objectiveId}`;
  const appActive = useAppActive();

  /**
   * Ce que cet écran a suivi de la conversation depuis son ouverture (le cache, lui, garde l'état d'une visite
   * précédente : il sert à l'affichage, pas à savoir ce que l'écran a vu).
   *
   * - `status` : l'état du workflow que l'écran connaît ; null tant qu'aucun n'a été lu, ou quand un envoi refusé
   *   laisse l'état réel à relire.
   * - `elsewhere` : un tour, ou un bout de tour, s'est joué ailleurs (le web, un autre appareil). L'écran n'a pas
   *   vu le message de la personne, ni ce qu'Akari a ajouté avec son accord : à la fin du tour, la conversation
   *   et les objectifs sont relus.
   */
  const followed = useRef<{ key: string; status: WorkflowStatus | null; elsewhere: boolean }>({
    key: conversationKey,
    status: null,
    elsewhere: false,
  });
  const followedHere = useCallback(() => {
    if (followed.current.key !== conversationKey) {
      followed.current = { key: conversationKey, status: null, elsewhere: false };
    }
    return followed.current;
  }, [conversationKey]);

  /** Un tour s'est joué ailleurs, en tout ou en partie : la conversation et les objectifs sont relus, une fois. */
  const catchUp = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: messagesKey });
    akariWrites.reloadAfterTurnElsewhere();
  }, [akariWrites, messagesKey, queryClient]);

  // Le quota se relève à cet instant : la réplique qui disait d'attendre s'en va. Le serveur reste seul juge :
  // l'horloge de l'appareil ne fait que retirer une phrase. Une application en veille n'a pas de minuteur : au
  // retour au premier plan, l'instant est regardé de nouveau (comme le jour courant, `useToday`).
  const until = refused?.until ?? null;
  useEffect(() => {
    if (!until) return undefined;
    const forget = () => setRefused((current) => (current?.until === until ? null : current));
    const delay = until.getTime() - Date.now();
    const timer = delay <= LONGEST_TIMER_DELAY_MS ? setTimeout(forget, Math.max(delay, 0)) : null;
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active' && until.getTime() <= Date.now()) forget();
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      subscription.remove();
    };
  }, [until]);

  /**
   * Un état du workflow arrive : son dernier message rejoint le fil, sans recharger la conversation. `previous` est
   * l'état que le cache tenait quand la lecture est partie. Une lecture abandonnée (partie avant un envoi, arrivée
   * après) dit l'état d'avant cet envoi : elle n'apprend rien sur le tour en cours.
   */
  const absorb = useCallback(
    (previous: WorkflowState | undefined, next: WorkflowState, abandoned = false) => {
      const here = followedHere();
      const before = here.status;
      if (!abandoned) here.status = next.status;

      // Sans historique encore chargé, rien à compléter : l'historique, quand il arrive, contient ce message.
      const registered = next.lastRegisteredMessage;
      const current = queryClient.getQueryData<ThreadMessage[]>(messagesKey);
      const { messages, added } =
        registered && current
          ? upsertRegisteredMessage(current, registered, userId)
          : { messages: current, added: null };
      if (added) queryClient.setQueryData<ThreadMessage[]>(messagesKey, messages);
      if (abandoned) return;

      // Une réponse d'Akari arrivée pendant un tour, ou alors que cet écran le croyait au repos (un tour joué
      // ailleurs) ; pas le dernier message d'une conversation qu'on ouvre.
      if (added?.speaker === 'akari' && (before !== null || previous?.status === 'processing')) {
        announcements.announce(AKARI_TEXTS.replied);
      }

      // Cet écran croyait Akari au repos, et un tour est en cours ou un message est arrivé : il s'est joué
      // ailleurs. Un tour trouvé en cours quand l'écran s'ouvre compte aussi, à la différence du client web : la
      // page web vient de charger les objectifs, alors qu'ici ils peuvent dater d'avant ce que ce tour a ajouté.
      const elsewhere =
        before === null
          ? next.status !== 'ready'
          : before === 'ready' && (next.status !== 'ready' || !!added);
      if (elsewhere) here.elsewhere = true;

      if (next.status === 'ready' && here.elsewhere) {
        here.elsewhere = false;
        catchUp();
      }
    },
    [announcements, catchUp, followedHere, messagesKey, queryClient, userId],
  );

  const history = useQuery({
    queryKey: messagesKey,
    queryFn: async () => {
      const conversation = unwrap(await assistant.getConversation(objectiveId));
      const loaded = toThreadMessages(conversation.messages, userId);
      // Un message tout juste envoyé, pas encore enregistré, reste au fil.
      const pending = (queryClient.getQueryData<ThreadMessage[]>(messagesKey) ?? []).filter(
        (message) => isPendingMessage(message) && !loaded.some((item) => item.text === message.text),
      );
      return [...loaded, ...pending];
    },
    enabled: enabled && userId !== null,
    staleTime: 0,
  });

  const workflow = useQuery({
    queryKey: stateKey,
    queryFn: async ({ signal }) => {
      const previous = queryClient.getQueryData<WorkflowState>(stateKey);
      const next = unwrap(await assistant.getState(objectiveId));
      absorb(previous, next, signal.aborted);
      return next;
    },
    enabled: enabled && userId !== null,
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.data?.status === 'processing' && sending.current === 0 ? AKARI_POLL_INTERVAL_MS : false,
  });

  // Le flux de l'assistant, tant que l'écran est affiché et l'application au premier plan : en arrière-plan la
  // connexion est fermée, et rouverte au retour (l'état est alors relu, comme tout ce que l'écran affiche). Il
  // s'arrête seul si l'objectif n'a pas de conversation ou si la session prend fin.
  useEffect(() => {
    if (!enabled || userId === null || !appActive) return undefined;
    /** Relit l'état sans attendre l'interrogation suivante ; pas pendant un envoi, dont l'état sera plus récent. */
    const rereadState = () => {
      if (sending.current === 0) void queryClient.refetchQueries({ queryKey: stateKey, exact: true });
    };
    return assistant.followEvents(objectiveId, {
      onEvent: (event) => {
        // Akari a répondu. Déjà au fil : l'interrogation l'a lue avant que l'annonce n'arrive.
        const thread = queryClient.getQueryData<ThreadMessage[]>(messagesKey);
        if (thread?.some((message) => message.id === event.replyMessageId)) return;
        // Cet écran ne suivait pas ce tour jusqu'au bout : il croyait Akari au repos (le tour s'est joué ailleurs),
        // ou attendait un accord (donné ailleurs). Pendant qu'un envoi part d'ici, la réponse annoncée est celle
        // d'un tour d'avant, que cet écran n'a pas vu non plus.
        const here = followedHere();
        if (here.status !== 'processing' || sending.current > 0) here.elsewhere = true;
        // L'état est déjà à jour : il est lu tout de suite.
        rereadState();
      },
      // Après une coupure, ce que le serveur a annoncé entre-temps est perdu : l'état est relu.
      onReopen: rereadState,
    });
  }, [appActive, assistant, enabled, followedHere, messagesKey, objectiveId, queryClient, stateKey, userId]);

  /** L'état rendu par un envoi : plus récent que toute lecture partie avant lui, qui est abandonnée. */
  const settle = useCallback(
    async (previous: WorkflowState | undefined, next: WorkflowState) => {
      await queryClient.cancelQueries({ queryKey: stateKey });
      absorb(previous, next);
      queryClient.setQueryData<WorkflowState>(stateKey, next);
    },
    [absorb, queryClient, stateKey],
  );

  /** La session a pris fin (ou une autre a commencé) pendant l'envoi : rien n'est à dire. */
  const sessionChanged = useCallback(() => session.user?.id !== userId, [session, userId]);

  /** Un envoi au workflow, pendant lequel l'état n'est pas interrogé. */
  const post = useCallback(async <T>(call: () => Promise<T>): Promise<T> => {
    sending.current += 1;
    try {
      return await call();
    } finally {
      sending.current -= 1;
    }
  }, []);

  const state = workflow.data;
  const historyLoaded = history.isSuccess || history.isError;

  const send = useCallback(
    async (text: string): Promise<boolean> => {
      const message = text.trim();
      if (!message) return false;
      sequence.current += 1;
      const pending = pendingMessage(message, sequence.current);
      queryClient.setQueryData<ThreadMessage[]>(messagesKey, (current) => [...(current ?? []), pending]);
      const previous = queryClient.getQueryData<WorkflowState>(stateKey);
      const here = followedHere();
      const result = await post(async () => {
        // Le tour commence tout de suite, pour la ligne d'état : un serveur qui se réveille peut tarder à répondre.
        // Une lecture en route est abandonnée d'abord : elle ramènerait le repos.
        await queryClient.cancelQueries({ queryKey: stateKey });
        // Ce tour part d'ici : sa suite se joue sur cet écran.
        here.status = 'processing';
        if (previous) {
          queryClient.setQueryData<WorkflowState>(stateKey, {
            ...previous,
            status: 'processing',
            activity: { step: 'saving-message', elapsedMs: 0, round: 0, done: [] },
          });
        }
        return assistant.sendMessage(objectiveId, message);
      });
      if (sessionChanged()) return false;
      if (!result.success) {
        queryClient.setQueryData<ThreadMessage[]>(messagesKey, (current) =>
          (current ?? []).filter((item) => item.id !== pending.id),
        );
        if (previous) queryClient.setQueryData<WorkflowState>(stateKey, previous);
        // L'état réel du workflow est relu, sans compter le repos qui arrive comme la fin d'un tour de cet écran.
        here.status = null;
        // Un tour est déjà en cours, lancé ailleurs : cet écran n'en a rien vu.
        if (result.error.code === 'WORKFLOW_BUSY') here.elsewhere = true;
        const refusal = sendRefusal(result.error);
        if (refusal.kind === 'reply') {
          // Le quota : Akari le dit dans le fil, qui ne se lit pas à voix haute de lui-même.
          setRefused({ key: conversationKey, text: refusal.text, until: refusal.until });
          announcements.announce(refusal.text);
        } else {
          announcements.report(refusal.text);
        }
        void workflow.refetch();
        return false;
      }
      // Accepté : le compte permet d'écrire à Akari, la réplique qui disait le contraire s'en va.
      setRefused(null);
      await settle(previous, result.data);
      return true;
    },
    [
      announcements,
      assistant,
      conversationKey,
      followedHere,
      messagesKey,
      objectiveId,
      post,
      queryClient,
      sessionChanged,
      settle,
      stateKey,
      workflow,
    ],
  );

  const respond = useCallback(
    async (granted: boolean): Promise<void> => {
      const current = queryClient.getQueryData<WorkflowState>(stateKey);
      const call = current?.pendingToolCall;
      // Un second toucher pendant que la réponse part n'en envoie pas une autre.
      if (!current || !call || sending.current > 0) return;
      const here = followedHere();
      const result = await post(async () => {
        // La demande disparaît tout de suite : Akari reprend son tour (interrogé une fois la réponse partie). Une
        // lecture en route est abandonnée d'abord : elle ramènerait la demande.
        await queryClient.cancelQueries({ queryKey: stateKey });
        here.status = 'processing';
        queryClient.setQueryData<WorkflowState>(stateKey, {
          ...current,
          status: 'processing',
          pendingToolCall: null,
        });
        return assistant.respondToPermission(objectiveId, granted, call.id);
      });
      if (sessionChanged()) return;
      if (!result.success) {
        // La demande avait déjà sa réponse : elle a été donnée ailleurs, cet écran n'a pas vu la suite.
        const answeredElsewhere = result.error.code === 'NO_PENDING_PERMISSION';
        if (answeredElsewhere) here.elsewhere = true;
        announcements.report(answeredElsewhere ? AKARI_TEXTS.permissionGone : AKARI_TEXTS.startConversation);
        // L'état est relu : une demande qui n'a pas reçu la réponse revient à l'écran.
        void workflow.refetch();
        return;
      }
      await settle(current, result.data);
      // Ce qu'Akari ajoute arrive sur l'arête dès que l'outil a fini, même si l'écran est quitté avant.
      if (granted && isWriteTool(call)) akariWrites.watch(objectiveId);
    },
    [
      akariWrites,
      announcements,
      assistant,
      followedHere,
      objectiveId,
      post,
      queryClient,
      sessionChanged,
      settle,
      stateKey,
      workflow,
    ],
  );

  const status = state?.status;
  return {
    messages: history.data ?? [],
    historyLoaded,
    historyFailed: history.isError,
    ready: historyLoaded && status === 'ready',
    processing: status === 'processing',
    activity: state?.activity,
    permission: status === 'awaiting-permission' ? permissionRequestOf(state?.pendingToolCall ?? null) : null,
    interrupted: status === 'ready' && state?.lastError != null,
    quota: refused?.key === conversationKey ? refused.text : null,
    send,
    respond,
    reload: () => {
      void history.refetch();
      void workflow.refetch();
    },
  };
}
