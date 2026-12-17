import Constants from 'expo-constants';
import { View } from 'react-native';
import {
  EBouton,
  EFeuille,
  EInitiale,
  EListeChoix,
  ETexte,
  creerStyles,
  useTheme,
} from '@empreinte-studio/react-native';
import { highestRole, identityOf } from '@/domain/session/user';
import { useAnnouncements } from '@/state/announcements';
import { useCurrentUser, useSessionActions } from '@/state/session';
import { pas } from '@/ui/fondations';
import { useCloseSheet } from '../sheets/sheet-frame';
import { SETTINGS_TEXTS as T } from './settings.texts';

const useStyles = creerStyles(() => ({
  section: {
    gap: pas['pas-3'],
  },
  personne: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: pas['pas-3'],
  },
  identite: {
    flex: 1,
    minWidth: 0,
  },
}));

/**
 * Les réglages, comme le menu « Réglages » du client web : la personne (son initiale, son nom et son type de
 * compte), le thème (Jour, Nuit, ou comme l'appareil), et, propre au téléphone, la déconnexion : le coffre de
 * l'appareil garde la session jusque-là. Le type de compte vient du rôle le plus élevé de la personne ; il
 * renseigne, il n'ouvre ni ne ferme rien ici.
 */
export function SettingsSheet() {
  const styles = useStyles();
  const close = useCloseSheet();
  const user = useCurrentUser();
  const { preference, definir } = useTheme();
  const { signOut } = useSessionActions();
  const announcements = useAnnouncements();
  const identity = identityOf(user);
  const role = highestRole(user);
  const version = Constants.expoConfig?.version;

  return (
    <EFeuille
      titre={T.title}
      onFermer={close}
      actions={
        <EBouton variante="nu" onPress={close}>
          {T.close}
        </EBouton>
      }
      testID="feuille-reglages"
    >
      <View style={styles.section}>
        <ETexte variante="section" role="heading">
          {T.theme}
        </ETexte>
        <EListeChoix
          libelle={T.theme}
          options={T.themeChoices}
          valeur={preference}
          onChoix={(choice) => {
            definir(choice);
            announcements.announce(T.themeAnnouncements[choice]);
          }}
          testID="theme"
        />
      </View>

      <View style={styles.section}>
        <ETexte variante="section" role="heading">
          {T.account}
        </ETexte>
        {identity ? (
          <View style={styles.personne}>
            <EInitiale nom={identity} />
            <View style={styles.identite}>
              <ETexte variante="detail" numberOfLines={1}>
                {identity}
              </ETexte>
              {role ? (
                <ETexte variante="detail" couleur="encre-douce" testID="type-de-compte">
                  {T.accountKinds[role]}
                </ETexte>
              ) : null}
            </View>
          </View>
        ) : null}
        <ETexte variante="detail" couleur="encre-douce">
          {T.signOutHelp}
        </ETexte>
        <EBouton onPress={() => void signOut()} testID="se-deconnecter">
          {T.signOut}
        </EBouton>
      </View>

      {version ? (
        <ETexte variante="detail" couleur="encre-douce">
          {T.version(version)}
        </ETexte>
      ) : null}
    </EFeuille>
  );
}
