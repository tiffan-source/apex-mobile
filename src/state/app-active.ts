import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

/**
 * Vrai tant que l'application n'est pas en arrière-plan (dans l'aperçu web : tant que l'onglet est visible). Ce
 * qui n'a de sens que sous les yeux de la personne s'arrête là, et reprend à son retour. Le passage bref d'iOS
 * par « inactive » (le centre de notifications, un appel qui arrive) ne compte pas comme un départ.
 */
export function useAppActive(): boolean {
  const [active, setActive] = useState(() => AppState.currentState !== 'background');

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (status) => setActive(status !== 'background'));
    return () => subscription.remove();
  }, []);

  return active;
}
