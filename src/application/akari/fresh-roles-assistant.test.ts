import {
  ALICE,
  FakeClock,
  InMemoryAuthGateway,
  InMemoryTokenStore,
  ScriptedAssistantGateway,
  quotaExceeded,
} from '@/testing/fakes';
import { flush } from '@/testing/in-memory-objectives-gateway';
import { SessionManager } from '../session/session-manager';
import { FreshRolesAssistant } from './fresh-roles-assistant';

/*
 * Un compte passé premium garde son jeton de compte standard jusqu'au renouvellement de la session : un message
 * refusé faute de quota la renouvelle une fois, et repart seul si les rôles ont changé.
 */

async function setup() {
  const clock = new FakeClock();
  const auth = new InMemoryAuthGateway(clock);
  const tokens = new InMemoryTokenStore({ session: auth.issue(), user: ALICE });
  const session = new SessionManager({ auth, tokens, clock });
  await session.restore();
  await flush();
  const inner = new ScriptedAssistantGateway();
  const assistant = new FreshRolesAssistant(inner, session);
  const refreshes = () => auth.calls.filter((call) => call === 'refresh').length;
  const sends = () => inner.calls.filter((call) => call.startsWith('send:')).length;
  return { clock, auth, session, inner, assistant, refreshes, sends };
}

describe('Akari avec des rôles à jour', () => {
  it('un message accepté part une fois, sans toucher à la session', async () => {
    const t = await setup();
    const result = await t.assistant.sendMessage('o1', 'Salut');
    expect(result.success && result.data.status).toBe('processing');
    expect(t.sends()).toBe(1);
    expect(t.refreshes()).toBe(0);
  });

  it('refusé faute de quota, le compte passé premium depuis : la session se renouvelle et le message repart seul', async () => {
    const t = await setup();
    t.auth.setRoles(ALICE.id, ['standard', 'premium']);
    t.inner.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });

    const result = await t.assistant.sendMessage('o1', 'Une quatrième question');

    expect(result.success && result.data.status).toBe('processing');
    expect(t.inner.calls).toEqual(['send:Une quatrième question', 'send:Une quatrième question']);
    expect(t.refreshes()).toBe(1);
    expect(t.session.user?.roles).toEqual(['standard', 'premium']);
  });

  it('sans rôle qui ouvre Akari, puis un rôle donné : pareil', async () => {
    const t = await setup();
    t.auth.setRoles(ALICE.id, ['admin']);
    t.inner.nextSendFailure = 'FORBIDDEN';

    const result = await t.assistant.sendMessage('o1', 'Tu es là ?');

    expect(result.success).toBe(true);
    expect(t.sends()).toBe(2);
  });

  it('les rôles n’ont pas changé : le refus est rendu tel quel, et le message ne repart pas', async () => {
    const t = await setup();
    const refusal = quotaExceeded({ limit: 3, window: 'total' });
    t.inner.nextSendFailure = refusal;

    const result = await t.assistant.sendMessage('o1', 'Une quatrième question');

    expect(result).toEqual({ success: false, error: refusal });
    expect(t.sends()).toBe(1);
    expect(t.refreshes()).toBe(1);
  });

  it('ne repart qu’une fois : un second refus est rendu', async () => {
    const t = await setup();
    t.auth.setRoles(ALICE.id, ['standard', 'premium']);
    const refusal = quotaExceeded({ limit: 10, window: 'day', resetsAt: '2026-10-26T00:00:00.000Z' });
    const refuse = t.inner.sendMessage.bind(t.inner);
    t.inner.sendMessage = (objectiveId, message) => {
      t.inner.nextSendFailure = refusal;
      return refuse(objectiveId, message);
    };

    const result = await t.assistant.sendMessage('o1', 'Encore');

    expect(result).toEqual({ success: false, error: refusal });
    expect(t.sends()).toBe(2);
    expect(t.refreshes()).toBe(1);
  });

  it('des refus à la suite ne renouvellent pas la session à chaque fois', async () => {
    const t = await setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      t.inner.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });
      await t.assistant.sendMessage('o1', 'Encore');
    }
    expect(t.refreshes()).toBe(1);

    // Une minute plus tard, le compte est passé premium : le refus suivant le découvre.
    t.clock.time += 60_000;
    t.auth.setRoles(ALICE.id, ['premium']);
    t.inner.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });
    const result = await t.assistant.sendMessage('o1', 'Encore');
    expect(result.success).toBe(true);
    expect(t.refreshes()).toBe(2);
  });

  it('les rôles ont changé pendant que le message partait : il repart aussi', async () => {
    const t = await setup();
    const send = t.inner.sendMessage.bind(t.inner);
    let first = true;
    t.inner.sendMessage = async (objectiveId, message) => {
      if (first) {
        first = false;
        // Pendant l'envoi, parti avec le jeton du compte standard, la session se renouvelle pour une autre raison
        // et prend le rôle donné entre-temps.
        t.auth.setRoles(ALICE.id, ['standard', 'premium']);
        await t.session.renew();
        t.inner.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });
      }
      return send(objectiveId, message);
    };

    const result = await t.assistant.sendMessage('o1', 'Encore');

    // La minute entre deux renouvellements court : rien n'est redemandé, les rôles connus suffisent.
    expect(result.success).toBe(true);
    expect(t.sends()).toBe(2);
    expect(t.refreshes()).toBe(1);
  });

  it.each(['WORKFLOW_BUSY', 'TOO_MANY_REQUESTS', 'NETWORK_UNREACHABLE'])(
    'un autre refus (%s) ne renouvelle rien',
    async (code) => {
      const t = await setup();
      t.inner.nextSendFailure = code;
      const result = await t.assistant.sendMessage('o1', 'Salut');
      expect(!result.success && result.error.code).toBe(code);
      expect(t.sends()).toBe(1);
      expect(t.refreshes()).toBe(0);
    },
  );

  it('sans réseau pour renouveler : le refus est rendu, la session reste', async () => {
    const t = await setup();
    t.auth.failNextRefresh('NETWORK_UNREACHABLE');
    t.inner.nextSendFailure = 'FORBIDDEN';
    const result = await t.assistant.sendMessage('o1', 'Salut');
    expect(!result.success && result.error.code).toBe('FORBIDDEN');
    expect(t.sends()).toBe(1);
    expect(t.session.state.get().status).toBe('signed-in');
  });

  it('passe le reste tel quel à la passerelle', async () => {
    const t = await setup();
    await t.assistant.getConversation('o1');
    await t.assistant.getState('o1');
    await t.assistant.respondToPermission('o1', true, 'appel-1');
    expect(t.inner.calls).toEqual(['conversation:o1', 'state:o1', 'permission:true:appel-1']);
  });
});
