import { focusManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from 'expo-router/testing-library';
import { AppState, type AppStateStatus } from 'react-native';
import { ALICE, awaitingPermission, processingState, quotaExceeded, readyState } from '@/testing/fakes';
import { createTestApp, renderApp, type TestApp } from '@/testing/test-app';
import { quotaReply } from '@/domain/akari/quota';
import { typeset } from '@/domain/shared/typography';

/*
 * Akari sur un objectif : l'invitation, le message envoyé, la demande d'accord, et ce qu'Akari ajoute à l'arête.
 */

function piano(app: TestApp) {
  app.objectives.seedObjective({ id: 'o1', title: 'Apprendre le piano' });
}

/** L'application passe au premier plan, ou le quitte. */
async function appBecomes(status: AppStateStatus) {
  const listeners = (AppState.addEventListener as jest.Mock).mock.calls
    .filter(([type]) => type === 'change')
    .map(([, listener]) => listener as (next: AppStateStatus) => void);
  await act(async () => {
    listeners.forEach((listener) => listener(status));
  });
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

describe('Akari', () => {
  it("invite à proposer des étapes, demande l'accord, et l'étape rejoint l'arête", async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');

    await fireEvent.press(await screen.findByRole('button', { name: 'Propose-moi des étapes' }));
    expect(app.assistant.calls).toContain('send:Propose-moi des étapes pour « Apprendre le piano ».');
    // Le message part tout de suite, en encre douce jusqu'à son enregistrement.
    expect(await screen.findByText('Propose-moi des étapes pour « Apprendre le piano ».')).toBeOnTheScreen();

    // Akari demande la permission d'ajouter une étape.
    app.assistant.upcoming.push(
      awaitingPermission('o1', {
        id: 'appel-1',
        name: 'createSubObjective',
        arguments: { title: 'Solfège', parentObjectiveId: 'o1' },
      }),
    );
    expect(
      await screen.findByText(
        "Je te propose d'ajouter l'étape « Solfège ». On l'ajoute ?",
        {},
        { timeout: 3000 },
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('Akari attend ton accord.')).toBeOnTheScreen();
    expect(app.announcer.said.map((item) => item.text)).toContain(
      typeset("Je te propose d'ajouter l'étape « Solfège ». On l'ajoute ?"),
    );

    // L'outil s'exécute côté serveur ; une fois fait, les objectifs se rechargent.
    app.objectives.seedObjective({ id: 'e-1', title: 'Solfège', parentId: 'o1' });
    app.assistant.upcoming.push(
      readyState('o1', {
        lastRegisteredMessage: {
          id: 'm-akari',
          sender: 'AI',
          content: "C'est ajouté. **Solfège** ouvre ton arête.",
          createdAt: new Date().toISOString(),
        },
      }),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Ajouter' }));
    expect(app.assistant.calls).toContain('permission:true:appel-1');

    expect(await screen.findByText('Solfège', {}, { timeout: 3000 })).toBeOnTheScreen();
    await waitFor(
      () =>
        expect(app.objectives.calls.filter((call) => call === 'getObjectiveTree').length).toBeGreaterThan(1),
      {
        timeout: 3000,
      },
    );
  });

  it('dit ce que fait Akari pendant un long tour, et efface son journal à la fin', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Où en suis-je ?');
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();

    app.assistant.upcoming.push(
      processingState('o1', 'reviewing', {
        round: 2,
        done: ['saving-message', 'thinking', 'checking-permission', 'reading'],
      }),
    );
    expect(await screen.findByText('Akari fait le point, 2e tour…', {}, { timeout: 3000 })).toBeOnTheScreen();
    expect(screen.getByText("J'ai noté ton message.")).toBeOnTheScreen();
    expect(screen.getByText("J'ai vérifié s'il me fallait ton accord.")).toBeOnTheScreen();
    expect(screen.getByText("J'ai regardé ton objectif.")).toBeOnTheScreen();

    // L'attente s'allonge : la ligne d'état le dit, le journal reste.
    app.assistant.upcoming.push(
      processingState('o1', 'reviewing', {
        round: 2,
        elapsedMs: 20_000,
        done: ['saving-message', 'thinking', 'checking-permission', 'reading'],
      }),
    );
    expect(await screen.findByText('Akari réfléchit encore…', {}, { timeout: 3000 })).toBeOnTheScreen();
    expect(screen.getByText("J'ai regardé ton objectif.")).toBeOnTheScreen();

    app.assistant.upcoming.push(
      readyState('o1', {
        lastRegisteredMessage: {
          id: 'm-akari',
          sender: 'AI',
          content: 'Ton objectif est vide.',
          createdAt: new Date().toISOString(),
        },
      }),
    );
    expect(await screen.findByText('Ton objectif est vide.', {}, { timeout: 3000 })).toBeOnTheScreen();
    expect(screen.queryByText("J'ai regardé ton objectif.")).not.toBeOnTheScreen();
    expect(screen.queryByText('Akari réfléchit encore…')).not.toBeOnTheScreen();
  });

  it('dit que la réponse à une demande d’accord est partie, le temps que le serveur la rende', async () => {
    const app = createTestApp();
    piano(app);
    app.assistant.state = awaitingPermission('o1', {
      id: 'appel-1',
      name: 'createSubObjective',
      arguments: { title: 'Solfège', parentObjectiveId: 'o1' },
    });
    await renderApp(app, '/objectifs/o1/akari');
    const accept = await screen.findByRole('button', { name: 'Ajouter' });

    app.assistant.holdPosts();
    await fireEvent.press(accept);

    expect(await screen.findByText('Akari reçoit ta réponse…')).toBeOnTheScreen();
    await act(() => app.assistant.releasePosts());
    expect(await screen.findByText('Akari ajoute ce que tu as accepté…')).toBeOnTheScreen();
  });

  it('ne dit pas qu’Akari ajoute quelque chose quand la personne refuse', async () => {
    const app = createTestApp();
    piano(app);
    app.assistant.state = awaitingPermission('o1', {
      id: 'appel-1',
      name: 'createSubObjective',
      arguments: { title: 'Solfège', parentObjectiveId: 'o1' },
    });
    await renderApp(app, '/objectifs/o1/akari');

    await fireEvent.press(await screen.findByRole('button', { name: 'Pas maintenant' }));

    expect(await screen.findByText('Akari fait le point…')).toBeOnTheScreen();
    expect(screen.queryByText('Akari ajoute ce que tu as accepté…')).not.toBeOnTheScreen();
  });

  it('dit dès l’envoi qu’Akari note le message, même si le serveur tarde à répondre', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Tu es là ?');
    app.assistant.holdPosts();

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();
    await act(() => app.assistant.releasePosts());
  });

  it('rouvre la zone de réponse quand le message est refusé', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Encore un message');
    app.assistant.nextSendFailure = 'WORKFLOW_BUSY';
    // La relecture qui suit le refus tarde : l'écran revient à l'état d'avant l'envoi sans l'attendre.
    app.assistant.holdStates();

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    await waitFor(() => expect(app.assistant.calls).toContain('send:Encore un message'));
    expect(await screen.findByDisplayValue('Encore un message')).toBeOnTheScreen();
    await waitFor(() => expect(screen.queryByText('Akari note ton message…')).not.toBeOnTheScreen());
    expect(screen.getByTestId('composeur-envoyer')).toBeEnabled();
    await act(() => app.assistant.releaseStates());
  });

  it('dit la limite dans le fil quand le quota est épuisé, sans perdre le message', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Une quatrième question');
    app.assistant.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    // Akari le dit lui-même, dans le fil et aux lecteurs d'écran : ni panne de connexion, ni note en haut de l'écran.
    const phrase = 'Ton compte me permet 3 réponses, et je te les ai données.';
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
    expect(app.announcer.said).toContainEqual({ text: phrase, politeness: 'polite' });
    expect(screen.queryByRole('button', { name: 'Compris' })).not.toBeOnTheScreen();
    // Le message revient dans la zone de réponse, qui reste ouverte : le serveur est seul juge.
    expect(screen.getByDisplayValue('Une quatrième question')).toBeOnTheScreen();
    await waitFor(() => expect(screen.getByTestId('composeur-envoyer')).toBeEnabled());

    // La règle a changé depuis : l'envoi suivant est accepté, et la réplique s'efface.
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();
    await waitFor(() => expect(screen.queryByText(phrase)).not.toBeOnTheScreen());
    expect(app.assistant.calls.filter((call) => call === 'send:Une quatrième question')).toHaveLength(2);
  });

  it('garde la réplique sur le quota tant qu’aucun message n’est accepté', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Une quatrième question');
    app.assistant.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    const phrase = 'Ton compte me permet 3 réponses, et je te les ai données.';
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
    await waitFor(() => expect(screen.getByTestId('composeur-envoyer')).toBeEnabled());

    // Le message repart : la réplique reste pendant qu'il part, le serveur n'a encore rien dit.
    app.assistant.holdPosts();
    app.assistant.nextSendFailure = 'TOO_MANY_REQUESTS';
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();
    expect(screen.getByText(phrase)).toBeOnTheScreen();

    // Refusé pour une autre raison : la note le dit, et ce qu'Akari disait du compte vaut toujours.
    await act(() => app.assistant.releasePosts());
    expect(
      await screen.findByText('Beaucoup de messages à la suite. Attends une minute, puis réessaie.'),
    ).toBeOnTheScreen();
    expect(screen.getByText(phrase)).toBeOnTheScreen();
    expect(screen.getByDisplayValue('Une quatrième question')).toBeOnTheScreen();
  });

  it('un compte passé premium n’a ni à se reconnecter, ni à renvoyer son message', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Une quatrième question');
    // Le quota du compte standard est épuisé ; depuis, le compte est passé premium, mais son jeton ne le dit pas.
    app.assistant.nextSendFailure = quotaExceeded({ limit: 3, window: 'total' });
    app.auth.setRoles(ALICE.id, ['standard', 'premium']);

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    // La session se renouvelle une fois, et le message repart seul : la personne ne voit qu'un envoi.
    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();
    await waitFor(() =>
      expect(app.assistant.calls.filter((call) => call === 'send:Une quatrième question')).toHaveLength(2),
    );
    expect(app.auth.calls.filter((call) => call === 'refresh')).toHaveLength(1);
    expect(app.services.session.user?.roles).toEqual(['standard', 'premium']);
    expect(
      screen.queryByText('Ton compte me permet 3 réponses, et je te les ai données.'),
    ).not.toBeOnTheScreen();
    expect(screen.queryByDisplayValue('Une quatrième question')).not.toBeOnTheScreen();
  });

  it('donne le moment du retour quand le quota se compte par jour ou par mois', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Encore une');
    const tenDaysAhead = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    tenDaysAhead.setUTCHours(0, 0, 0, 0);
    const refusal = quotaExceeded({ limit: 50, window: 'month', resetsAt: tenDaysAhead.toISOString() });
    app.assistant.nextSendFailure = refusal;

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    const phrase = quotaReply(refusal, new Date());
    expect(phrase).toContain(
      'Ton compte me permet 50 réponses par mois, et je te les ai données. Je te retrouve le ',
    );
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
  });

  it('dit qu’il ne peut pas répondre quand aucun rôle n’ouvre Akari', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Tu es là ?');
    app.assistant.nextSendFailure = 'FORBIDDEN';

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    expect(
      await screen.findByText("Ton compte ne me permet pas de te répondre pour l'instant."),
    ).toBeOnTheScreen();
    expect(screen.getByDisplayValue('Tu es là ?')).toBeOnTheScreen();
  });

  it('retire la réplique quand le quota se relève, sans attendre un envoi', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Encore une');
    app.assistant.nextSendFailure = quotaExceeded({
      limit: 10,
      window: 'day',
      resetsAt: new Date(Date.now() + HOUR_MS).toISOString(),
    });

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    const phrase = /^Ton compte me permet 10 réponses par jour, et je te les ai données\. Je te retrouve /;
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
    await act(async () => {
      jest.advanceTimersByTime(HOUR_MS - 60_000);
    });
    expect(screen.getByText(phrase)).toBeOnTheScreen();

    // L'heure du retour : la phrase qui disait d'attendre s'en va, le message est toujours dans la zone de réponse.
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.queryByText(phrase)).not.toBeOnTheScreen();
    expect(screen.getByDisplayValue('Encore une')).toBeOnTheScreen();
    // La personne a écrit : l'invitation ne revient pas.
    expect(screen.queryByRole('button', { name: 'Propose-moi des étapes' })).not.toBeOnTheScreen();
  });

  it('regarde au retour au premier plan si le quota s’est relevé pendant la veille', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Encore une');
    // Plus loin que ce qu'un minuteur sait attendre : seul le retour au premier plan le dira.
    const resetsAt = new Date(Date.now() + 40 * DAY_MS);
    app.assistant.nextSendFailure = quotaExceeded({
      limit: 50,
      window: 'month',
      resetsAt: resetsAt.toISOString(),
    });

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    const phrase = /^Ton compte me permet 50 réponses par mois, et je te les ai données\. Je te retrouve le /;
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
    await act(async () => {
      jest.advanceTimersByTime(HOUR_MS);
    });
    expect(screen.getByText(phrase)).toBeOnTheScreen();

    // De retour avant l'heure : la phrase vaut toujours.
    await appBecomes('background');
    await appBecomes('active');
    expect(screen.getByText(phrase)).toBeOnTheScreen();

    // De retour après : elle s'en va.
    await appBecomes('background');
    jest.setSystemTime(new Date(resetsAt.getTime() + 1000));
    await appBecomes('active');
    expect(screen.queryByText(phrase)).not.toBeOnTheScreen();
  });

  it('n’invite pas à ce que le compte ne permet pas, et rend l’invitation quand il le permet de nouveau', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    app.assistant.nextSendFailure = quotaExceeded({
      limit: 10,
      window: 'day',
      resetsAt: new Date(Date.now() + HOUR_MS).toISOString(),
    });

    await fireEvent.press(await screen.findByRole('button', { name: 'Propose-moi des étapes' }));

    // Sa réplique sur le quota prend la place de l'invitation.
    const phrase = /^Ton compte me permet 10 réponses par jour, et je te les ai données\. Je te retrouve /;
    expect(await screen.findByText(phrase)).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Propose-moi des étapes' })).not.toBeOnTheScreen();

    // Le quota se relève : l'invitation revient (son message n'a pas sa place dans la zone de réponse, rien n'est
    // à réécrire), et il part.
    await act(async () => {
      jest.advanceTimersByTime(HOUR_MS);
    });
    expect(screen.queryByText(phrase)).not.toBeOnTheScreen();
    await fireEvent.press(await screen.findByRole('button', { name: 'Propose-moi des étapes' }));
    expect(await screen.findByText('Akari note ton message…')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Propose-moi des étapes' })).not.toBeOnTheScreen();
    expect(app.assistant.calls.filter((call) => call.startsWith('send:Propose-moi des étapes'))).toHaveLength(
      2,
    );
  });

  it('rend l’invitation dont le message n’a pas pu partir, quelle que soit la raison', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    app.assistant.nextSendFailure = 'TOO_MANY_REQUESTS';

    await fireEvent.press(await screen.findByRole('button', { name: 'Propose-moi des étapes' }));

    expect(
      await screen.findByText('Beaucoup de messages à la suite. Attends une minute, puis réessaie.'),
    ).toBeOnTheScreen();
    expect(await screen.findByRole('button', { name: 'Propose-moi des étapes' })).toBeOnTheScreen();
  });

  it('signale un envoi trop rapproché par sa raison, pas par une panne de connexion', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Et encore');
    app.assistant.nextSendFailure = 'TOO_MANY_REQUESTS';

    await fireEvent.press(screen.getByTestId('composeur-envoyer'));

    expect(
      await screen.findByText('Beaucoup de messages à la suite. Attends une minute, puis réessaie.'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Compris' })).toBeOnTheScreen();
    expect(screen.getByDisplayValue('Et encore')).toBeOnTheScreen();
  });

  it('une lecture partie avant l’envoi n’efface pas la ligne d’état pendant qu’il part', async () => {
    const app = createTestApp();
    piano(app);
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByLabelText('Réponds à Akari'), 'Par où je reprends ?');
    await waitFor(() => expect(screen.getByTestId('composeur-envoyer')).toBeEnabled());

    app.assistant.holdStates();
    await act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(app.assistant.calls.filter((call) => call === 'state:o1')).toHaveLength(2));

    app.assistant.holdPosts();
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    await waitFor(() => expect(app.assistant.calls).toContain('send:Par où je reprends ?'));
    await act(() => app.assistant.releaseStates());
    // Le temps qu'une lecture qui n'aurait pas été abandonnée arrive à l'écran.
    await act(() => jest.advanceTimersByTimeAsync(100));

    expect(screen.getByText('Akari note ton message…')).toBeOnTheScreen();
    await act(() => app.assistant.releasePosts());
  });

  it('propose des pas pour l’étape d’où l’on vient', async () => {
    const app = createTestApp();
    piano(app);
    app.objectives.seedObjective({ id: 's1', title: 'Solfège', parentId: 'o1' });
    await renderApp(app, '/objectifs/o1/akari?etape=s1');
    expect(
      await screen.findByText("Je peux te proposer des pas pour l'étape « Solfège »."),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Propose-moi des pas' })).toBeOnTheScreen();
  });

  it('reprend une conversation en cours, rendue en Markdown', async () => {
    const app = createTestApp();
    piano(app);
    app.assistant.conversation = [
      { id: 'm1', sender: 'u-alice', content: 'Par où commencer ?', createdAt: '2026-10-20T10:00:00.000Z' },
      {
        id: 'm2',
        sender: 'AI',
        content: 'Commence par :\n\n- le **solfège**\n- les gammes',
        createdAt: '2026-10-20T10:00:05.000Z',
      },
    ];
    await renderApp(app, '/objectifs/o1/akari');
    expect(await screen.findByText('Par où commencer ?')).toBeOnTheScreen();
    expect(screen.getByText('solfège')).toBeOnTheScreen();
    expect(screen.getByText('les gammes')).toBeOnTheScreen();
    // Une conversation déjà commencée n'a pas d'invitation.
    expect(screen.queryByRole('button', { name: 'Propose-moi des étapes' })).not.toBeOnTheScreen();
  });

  it('un état lu avant l’envoi, et arrivé après, ne fait pas croire que le tour est fini', async () => {
    const app = createTestApp();
    piano(app);
    app.assistant.conversation = [
      { id: 'm1', sender: 'AI', content: 'On reprend ?', createdAt: '2026-10-20T10:00:00.000Z' },
    ];
    await renderApp(app, '/objectifs/o1/akari');
    await fireEvent.changeText(await screen.findByTestId('composeur-saisie'), 'Par où je reprends ?');
    await waitFor(() => expect(screen.getByTestId('composeur-envoyer')).toBeEnabled());

    // L'application revient au premier plan : une lecture de l'état part (le serveur répond « prêt »)…
    app.assistant.holdStates();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(app.assistant.calls.filter((call) => call === 'state:o1')).toHaveLength(2));

    // … la personne envoie son message, puis la lecture d'avant arrive.
    await fireEvent.press(screen.getByTestId('composeur-envoyer'));
    await waitFor(() => expect(app.assistant.calls).toContain('send:Par où je reprends ?'));
    await act(() => app.assistant.releaseStates());

    // Le tour continue : l'état est encore interrogé, et la réponse d'Akari arrive.
    app.assistant.upcoming.push(
      readyState('o1', {
        lastRegisteredMessage: {
          id: 'm-akari',
          sender: 'AI',
          content: 'Reprends par l’endurance.',
          createdAt: new Date().toISOString(),
        },
      }),
    );
    expect(await screen.findByText('Reprends par l’endurance.', {}, { timeout: 3000 })).toBeOnTheScreen();
  });
});
