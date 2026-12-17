import { CLIENT_ERRORS } from '../shared/result';
import { AUTH_FORM_MESSAGES, AUTH_SERVER_MESSAGES, authReport, validateCredentials } from './auth';
import { expiresSoon, hasRole, highestRole, identityOf, parseRoles, sameRoles } from './user';

describe('les identifiants', () => {
  it('demandent une adresse complète et un mot de passe assez long', () => {
    expect(validateCredentials('sign-in', { email: '', password: '', confirmPassword: '' })).toEqual({
      email: AUTH_FORM_MESSAGES.emailRequired,
      password: AUTH_FORM_MESSAGES.passwordRequired,
    });
    expect(
      validateCredentials('sign-in', { email: 'anlyou@', password: '123', confirmPassword: '' }),
    ).toEqual({
      email: AUTH_FORM_MESSAGES.emailIncomplete,
      password: AUTH_FORM_MESSAGES.passwordTooShort,
    });
    expect(
      validateCredentials('sign-in', { email: ' anlyou@apex.fr ', password: 'secret1', confirmPassword: '' }),
    ).toEqual({});
  });

  it('à la création d’un compte, la même confirmation', () => {
    const values = { email: 'anlyou@apex.fr', password: 'secret1', confirmPassword: 'secret2' };
    expect(validateCredentials('create-account', values)).toEqual({
      confirmPassword: AUTH_FORM_MESSAGES.passwordMismatch,
    });
    expect(validateCredentials('create-account', { ...values, confirmPassword: 'secret1' })).toEqual({});
  });
});

describe('les réponses du serveur', () => {
  const failure = (code: string, details?: { path: string; message: string }[]) => ({
    code,
    message: 'technique',
    ...(details ? { details } : {}),
  });

  it('chaque code a sa phrase, rattachée à son champ', () => {
    expect(authReport(failure('INVALID_CREDENTIALS'), 'sign-in')).toEqual({
      field: 'password',
      text: AUTH_SERVER_MESSAGES.wrongCredentials,
    });
    expect(authReport(failure('USER_ALREADY_EXIST'), 'create-account').field).toBe('email');
    expect(authReport(failure('EMAIL_NOT_CONFIRMED'), 'sign-in')).toEqual({
      field: null,
      text: AUTH_SERVER_MESSAGES.emailNotConfirmed,
    });
    expect(
      authReport(failure('VALIDATION_ERROR', [{ path: 'email', message: 'Invalid email' }]), 'sign-in').field,
    ).toBe('email');
    expect(authReport(failure(CLIENT_ERRORS.unreachable), 'sign-in').text).toBe(
      AUTH_SERVER_MESSAGES.unreachable,
    );
  });

  it('un détail qui ne liste pas de champs ne désigne aucun champ', () => {
    const refused = { code: 'VALIDATION_ERROR', message: 'technique', details: { email: 'Invalid email' } };
    expect(authReport(refused, 'sign-in')).toEqual({
      field: null,
      text: AUTH_SERVER_MESSAGES.signInFallback,
    });
  });

  it('jamais le message technique : un code inconnu donne la phrase de repli', () => {
    expect(authReport(failure('UNKNOWN_ERROR'), 'sign-in').text).toBe(AUTH_SERVER_MESSAGES.signInFallback);
    expect(authReport(failure('UNKNOWN_ERROR'), 'create-account').text).toBe(
      AUTH_SERVER_MESSAGES.createAccountFallback,
    );
  });
});

describe('la personne et sa session', () => {
  it('se nomme par son nom, sinon son adresse', () => {
    expect(identityOf({ id: '1', name: ' ', email: 'anlyou@apex.fr', roles: [] })).toBe('anlyou@apex.fr');
  });

  it('ne garde que les rôles que ce client connaît, une fois chacun', () => {
    expect(parseRoles(['premium', 'standard', 'premium'])).toEqual(['standard', 'premium']);
    // Un rôle que le serveur ajouterait un jour, ou une valeur qui n'en est pas un : ignorés sans panne.
    expect(parseRoles(['admin', 'superadmin', 42, null])).toEqual(['admin']);
    for (const value of [undefined, null, 'admin', { roles: ['admin'] }])
      expect(parseRoles(value)).toEqual([]);
  });

  it('nomme le compte par son rôle le plus élevé', () => {
    expect(highestRole({ roles: ['standard'] })).toBe('standard');
    expect(highestRole({ roles: ['standard', 'premium'] })).toBe('premium');
    expect(highestRole({ roles: ['admin', 'standard'] })).toBe('admin');
    expect(highestRole({ roles: [] })).toBeNull();
    expect(highestRole(null)).toBeNull();
  });

  it('dit si la personne a un rôle, et si deux listes portent les mêmes', () => {
    expect(hasRole({ roles: ['standard', 'premium'] }, 'premium')).toBe(true);
    expect(hasRole({ roles: ['standard'] }, 'premium')).toBe(false);
    expect(hasRole(null, 'standard')).toBe(false);
    expect(sameRoles(['standard', 'premium'], ['premium', 'standard'])).toBe(true);
    expect(sameRoles(['standard'], ['standard', 'premium'])).toBe(false);
    expect(sameRoles([], [])).toBe(true);
  });

  it('sait quand renouveler le jeton', () => {
    const now = Date.parse('2026-10-25T20:00:00.000Z');
    const session = { accessToken: 'a', refreshToken: 'r', expiresAt: '2026-10-25T20:00:30.000Z' };
    expect(expiresSoon(session, now, 60_000)).toBe(true);
    expect(expiresSoon({ ...session, expiresAt: '2026-10-25T21:00:00.000Z' }, now, 60_000)).toBe(false);
    expect(expiresSoon({ ...session, expiresAt: 'illisible' }, now, 60_000)).toBe(true);
  });
});
