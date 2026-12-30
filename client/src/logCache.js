// Ce que le « + » propose (la carte, mes habitudes, mes lieux), gardé en mémoire d'une ouverture à l'autre :
// affiché tout de suite, puis remplacé par la réponse fraîche du serveur. Sans ça, chaque ouverture attendait le
// réseau (une demi-seconde sur mobile) avant de montrer la moindre proposition. Rangé par compte : un autre compte
// connecté sur ce téléphone ne voit pas les propositions du précédent.
import { api } from './api.js'

const store = new Map() // `${userId}:${path}` -> réponse
const inFlight = new Map() // même requête déjà partie (préchargement pas fini) : on l'attend au lieu d'en refaire une
// Change à chaque changement de compte (connexion, déconnexion) : une réponse demandée avant n'est pas rangée (elle a pu
// partir avec le jeton d'un autre compte), un préchargement prévu avant ne part pas
let session = 0
let timer = null

/** Compte connecté changé (ou déconnexion) : on oublie tout, et le préchargement en attente est annulé */
export function resetLog() {
  session++
  clearTimeout(timer)
  timer = null
  store.clear()
  inFlight.clear()
}

function fetchInto(userId, path) {
  const k = `${userId}:${path}`
  const s = session
  if (!inFlight.has(k)) {
    const req = api(path)
      .then((r) => (s === session && store.set(k, r), r))
      .finally(() => inFlight.get(k) === req && inFlight.delete(k))
    inFlight.set(k, req)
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
  const s = session
  // (déjà chargé entre-temps, par un « + » ouvert avant : pas redemandé)
  const run = async () => {
    for (const p of LOG_PATHS) {
      if (s !== session) return
      if (!store.has(`${userId}:${p}`)) await fetchInto(userId, p).catch(() => {})
    }
  }
  const idle = () => ('requestIdleCallback' in window ? requestIdleCallback(run, { timeout: 5000 }) : run())
  clearTimeout(timer)
  timer = setTimeout(idle, 4000)
}
