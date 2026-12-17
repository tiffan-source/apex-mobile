import { fetch as expoFetch } from 'expo/fetch';

/**
 * Un `fetch` dont la réponse se lit au fil de l'eau (`response.body`), pour le flux d'événements d'Apex Brain :
 * celui d'Expo sur iOS et Android, celui du navigateur dans l'aperçu web. Le `fetch` historique de React Native
 * ne rend le corps qu'une fois la réponse finie : un flux qui ne finit pas n'y arriverait jamais.
 */
export function streamingFetch(request: Request): Promise<Response> {
  return expoFetch(request);
}
