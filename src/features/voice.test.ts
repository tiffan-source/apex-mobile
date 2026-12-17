import {
  AKARI_JOURNAL,
  AKARI_STATUS,
  AKARI_STILL_THINKING,
  AKARI_TAKING_LONGER,
  processingPhrase,
} from '@/domain/akari/assistant';
import { AKARI_TEXTS } from '@/domain/akari/conversation';
import { AKARI_NOT_ALLOWED, quotaReply } from '@/domain/akari/quota';
import { collectTexts, voiceIssues } from '@/domain/shared/voice';
import { AKARI_SCREEN_TEXTS } from './akari/akari.texts';
import { AUTH_TEXTS } from './auth/auth.texts';
import { MATRIX_TEXTS } from './matrix/matrix.texts';
import { NEW_OBJECTIVE_TEXTS } from './new-objective/new-objective.texts';
import { OBJECTIVE_TEXTS } from './objective/objective.texts';
import { OBJECTIVES_TEXTS } from './objectives/objectives.texts';
import { SETTINGS_TEXTS } from './settings/settings.texts';
import { SHELL_TEXTS } from './shell/shell.texts';
import { SHEETS_TEXTS } from './sheets/sheets.texts';

/*
 * Chaque phrase des écrans parle comme Empreinte : tutoiement, phrases courtes, jamais « erreur », « échec »,
 * « supprimer », « en retard », de pourcentage, de point d'exclamation ni d'emoji. Les phrases construites
 * (« Ouvrir « … » ») sont vérifiées avec un exemple.
 */
const samples = [
  OBJECTIVES_TEXTS.openLabel('Courir un semi-marathon'),
  OBJECTIVE_TEXTS.arete(3),
  OBJECTIVE_TEXTS.stageMarker(true),
  OBJECTIVE_TEXTS.stageMarker(false),
  OBJECTIVE_TEXTS.stageChosen(false, 'Fractionné'),
  OBJECTIVE_TEXTS.editTaskLabel('Sortie de 30 minutes'),
  OBJECTIVE_TEXTS.looseHint(true),
  OBJECTIVE_TEXTS.looseHint(false),
  AKARI_SCREEN_TEXTS.summary("Jusqu'en mai", 4, 13),
  AKARI_SCREEN_TEXTS.stageTasks(2),
  AKARI_SCREEN_TEXTS.looseTasks(1),
  MATRIX_TEXTS.filterChosen('Apprendre le piano', '1 pas'),
  SHEETS_TEXTS.task.quadrant('maintenant'),
  SHEETS_TEXTS.eraseStage.arete(6),
  SHEETS_TEXTS.eraseStage.arete(1),
  SHEETS_TEXTS.eraseStage.carries('Endurance', { done: 4, total: 7 }),
  SHEETS_TEXTS.eraseStage.carries('Endurance', { done: 0, total: 0 }),
  SHEETS_TEXTS.eraseObjective.carries(6, { done: 9, total: 21 }),
  SHEETS_TEXTS.eraseObjective.carries(0, { done: 0, total: 0 }),
  SETTINGS_TEXTS.version('0.1.0'),
  processingPhrase({ step: 'reviewing', elapsedMs: 0, round: 3, done: [] }),
  AKARI_STILL_THINKING,
  AKARI_TAKING_LONGER,
  AKARI_NOT_ALLOWED,
  ...(['total', 'day', 'month'] as const).map((window) =>
    quotaReply(
      {
        code: 'AKARI_QUOTA_EXCEEDED',
        message: '',
        details: {
          limit: 10,
          used: 10,
          window,
          resetsAt: window === 'total' ? null : '2099-01-01T00:00:00.000Z',
        },
      },
      new Date('2098-12-17T09:19:00.000Z'),
    ),
  ),
];

const texts = [
  ...collectTexts([
    AKARI_JOURNAL,
    AKARI_SCREEN_TEXTS,
    AKARI_STATUS,
    AKARI_TEXTS,
    AUTH_TEXTS,
    MATRIX_TEXTS,
    NEW_OBJECTIVE_TEXTS,
    OBJECTIVE_TEXTS,
    OBJECTIVES_TEXTS,
    SETTINGS_TEXTS,
    SHELL_TEXTS,
    SHEETS_TEXTS,
  ]),
  ...samples,
];

describe('La voix des écrans', () => {
  it.each(texts)('« %s » parle comme Empreinte', (text) => {
    expect(voiceIssues(text)).toEqual([]);
  });
});
