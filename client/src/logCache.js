// Ce que le « + » propose (la carte, mes habitudes, mes lieux), gardé en mémoire d'une ouverture à l'autre :
// affiché tout de suite, puis remplacé par la réponse fraîche du serveur. Sans ça, chaque ouverture attendait le
// réseau (une demi-seconde sur mobile) avant de montrer la moindre proposition. Rangé par compte : un autre compte
// connecté sur ce téléphone ne voit pas les propositions du précédent.
import { api } from './api.js'

const store = new Map() // `${userId}:${path}` -> réponse
const inFlight = new Map() // même requête déjà partie (préchargement pas fini) : on l'attend au lieu d'en refaire une

function fetchInto(userId, path) {
  const k = `${userId}:${path}`
  if (!inFlight.has(k)) {
    inFlight.set(k, api(path).then((r) => (store.set(k, r), r)).finally(() => inFlight.delete(k)))
  }
  return inFlight.get(k)
}

/** Donne tout de suite la dernière réponse connue (s'il y en a une) à `apply`, puis la fraîche */
export function cachedGet(userId, path, apply) {
  const k = `${userId}:${path}`
  if (store.has(k)) apply(store.get(k))
  return fetchInto(userId, path).then(apply).catch(() => {})
}

/**
 * Après l'ouverture de l'appli, une fois l'écran affiché : le premier « + » n'aura pas à attendre. Pas tout de suite :
 * le serveur traite une requête à la fois, la carte passerait devant l'activité qu'on attend. Puis une à une.
 */
export const LOG_PATHS = ['/drinks/favorites', '/drinks/places', '/products']
export function prefetchLog(userId) {
  const run = async () => {
    for (const p of LOG_PATHS) await fetchInto(userId, p).catch(() => {})
  }
  const idle = () => ('requestIdleCallback' in window ? requestIdleCallback(run, { timeout: 5000 }) : run())
  setTimeout(idle, 4000)
}
