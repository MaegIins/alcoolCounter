// Navigation de l'appli, partagée par tous les composants. Pas de routeur : chaque écran a son URL
// (history.pushState), on peut recharger, partager un lien, et le bouton retour du navigateur marche.
//   /                 Ma soirée          /activite          Activité de la bande
//   /carte            La carte           /reglages          Réglages
//   (Activité et Carte : leurs réglages en paramètres, ?fil=abonnements, ?rubrique=lieux&q=bar&page=2)
//   /notifs           Mes notifs
//   /profil/12        Profil (?onglet=boissons|stats|journal|badges)
//   /boisson/34       Page d'une boisson
//   /lieu/5           Page d'un lieu
//   /conso/78         Page d'une conso (avis, photo, likes, commentaires)
//   /soiree/2026-11-21 Résumé d'une soirée passée de la bande (stats, photos)
import { reactive, watch, computed } from 'vue'
import { urlOf, parseUrl } from './utils.js'

export const ui = reactive({
  view: 'home', // 'home' (ma soirée) | 'feed' (activité) | 'carte' | 'user' | 'product' | 'settings'
  userId: null, // profil affiché (view = 'user')
  productId: null, // page d'une boisson (view = 'product')
  placeId: null, // page d'un lieu (view = 'place')
  postId: null, // page d'une conso (view = 'post')
  nightDay: null, // résumé d'une soirée (view = 'night')
  tab: null, // onglet du profil
  q: {}, // réglages de l'écran de liste dans l'URL (recherche, filtres, page) : voir useQuery
  back: false, // ouvert depuis un autre écran de l'appli : « ← Retour » possible
  log: null, // fenêtre « + » : null = fermée ; {} ; { product } ; { drink } ; { edit: conso }
  refresh: 0, // incrémenté après chaque changement de données : les écrans rechargent
  // Compteur de l'accueil : 'alcool' (la pinte) ou 'cafeine' (la tasse) ; les stats de l'accueil suivent. Retenu sur l'appareil.
  gauge: (() => { try { return localStorage.getItem('counter-gauge') === 'cafeine' ? 'cafeine' : 'alcool' } catch { return 'alcool' } })(),
})
watch(() => ui.gauge, (g) => { try { localStorage.setItem('counter-gauge', g) } catch {} })

const state = () => ({ view: ui.view, userId: ui.userId, productId: ui.productId, placeId: ui.placeId, postId: ui.postId, nightDay: ui.nightDay, tab: ui.tab, q: { ...ui.q }, back: ui.back })
// Défilement à remettre après un retour arrière (repris par l'écran qui sait le faire : l'activité, avec sa liste en mémoire)
let pendingScroll = 0
export const takeScroll = () => {
  const y = pendingScroll
  pendingScroll = 0
  return y
}
function show(next, { replace = false, back = false } = {}) {
  // Fenêtre « + » ouverte (elle a son entrée d'historique) : le nouvel écran la remplace
  if (history.state?.sheet) replace = true
  // On retient où on en était sur l'écran qu'on quitte (réglages tapés à l'instant compris), pour y revenir avec « Retour »
  else if (!replace) {
    flushUrl()
    history.replaceState({ ...history.state, scrollY: window.scrollY }, '')
  }
  pendingScroll = 0
  ui.log = null
  Object.assign(ui, { userId: null, productId: null, placeId: null, postId: null, nightDay: null, tab: null, q: {} }, next, { back })
  const url = urlOf(ui) + window.location.hash
  if (replace) history.replaceState(state(), '', url)
  else if (url !== window.location.pathname + window.location.search) history.pushState(state(), '', url)
  else history.replaceState(state(), '', url)
  window.scrollTo({ top: 0 })
}

// Au chargement : l'écran de l'URL. Les paramètres de lien d'invitation (?bande=) sont gérés par App.vue.
Object.assign(ui, parseUrl(window.location.pathname, window.location.search), { back: !!history.state?.back })
history.replaceState(state(), '', window.location.href)
// Bouton retour / avant du navigateur
window.addEventListener('popstate', (e) => {
  // Bouton « avant » vers une fenêtre « + » déjà fermée : on n'y reste pas
  if (e.state?.sheet) return history.back()
  const closingSheet = !!ui.log
  Object.assign(ui, { q: {} }, e.state ?? { ...parseUrl(window.location.pathname, window.location.search), back: false })
  ui.log = null
  if (!closingSheet) {
    window.scrollTo({ top: 0 }) // retour qui ferme la fenêtre : on reste où on était
    pendingScroll = e.state?.scrollY ?? 0
  }
})

/** Onglet (barre du bas, logo…) */
export const go = (view) => show({ view })
/** Profil de quelqu'un ; `fromTab` = ouvert depuis la barre du bas (pas de « Retour ») */
export const openUser = (id, { fromTab = false, tab = null } = {}) => {
  if (ui.view === 'user' && ui.userId === id && (!tab || ui.tab === tab)) return
  show({ view: 'user', userId: id, tab }, { back: !fromTab })
}
/** Page d'une boisson de la carte */
export const openProduct = (id) => {
  if (ui.view === 'product' && ui.productId === id) return
  show({ view: 'product', productId: id }, { back: true })
}
/** Page d'un lieu */
export const openPlace = (id) => {
  if (!id || (ui.view === 'place' && ui.placeId === id)) return
  show({ view: 'place', placeId: id }, { back: true })
}
/** Mes notifs (cloche de l'en-tête) */
export const openNotifs = () => ui.view !== 'notifs' && show({ view: 'notifs' }, { back: true })
/** Page d'une conso (avis, photo, likes, commentaires) */
export const openPost = (id) => {
  if (!id || (ui.view === 'post' && ui.postId === id)) return
  show({ view: 'post', postId: id }, { back: true })
}
/** Résumé d'une soirée passée de la bande */
export const openNight = (day) => {
  if (!day || (ui.view === 'night' && ui.nightDay === day)) return
  show({ view: 'night', nightDay: day }, { back: true })
}
/** N'importe quel écran depuis son URL (appui sur une notif push) */
export function openUrl(url) {
  const u = new URL(url, window.location.origin)
  show(parseUrl(u.pathname, u.search), { back: true })
}
/** Onglet du profil, dans l'URL sans nouvelle entrée d'historique */
export function setTab(tab) {
  ui.tab = tab
  history.replaceState(state(), '', urlOf(ui))
}
/** « ← Retour » : l'écran d'avant dans l'appli, sinon Ma journée */
export function goBack() {
  if (ui.back) history.back()
  else go('home')
}
/** Fenêtre « + ». Elle a sa propre entrée d'historique : le bouton retour (Android, navigateur) la ferme. */
export function openLog(preset = {}) {
  if (!ui.log) history.pushState({ ...state(), sheet: true }, '', window.location.href)
  ui.log = preset
}
export function closeLog() {
  if (!ui.log) return
  if (history.state?.sheet) history.back() // popstate remet ui.log à null
  else ui.log = null
}
export const bump = () => ui.refresh++

// Un réglage de l'écran de liste (recherche, filtre, page…) lu et écrit dans l'URL. La valeur par défaut n'y figure pas.
// L'URL est réécrite sans nouvelle entrée d'historique (« Retour » ne défait pas la recherche lettre par lettre),
// et un peu après la frappe (Safari refuse plus de 100 réécritures en 30 s).
//   const search = useQuery('q', '')   const page = useQuery('page', 1)   const favs = useQuery('favoris', false)
let urlTimer = null
const replaceUrl = () => history.replaceState({ ...history.state, ...state() }, '', urlOf(ui) + window.location.hash)
const writeUrl = () => {
  clearTimeout(urlTimer)
  urlTimer = setTimeout(() => {
    urlTimer = null
    replaceUrl()
  }, 250)
}
// Avant de quitter l'écran : la réécriture en attente tout de suite, sur l'entrée de cet écran
function flushUrl() {
  if (!urlTimer) return
  clearTimeout(urlTimer)
  urlTimer = null
  replaceUrl()
}
/** Remplace tous les réglages de l'écran dans l'URL (changer de rubrique repart d'une recherche vide) */
export function setQuery(q) {
  ui.q = Object.fromEntries(Object.entries(q).filter(([, v]) => v != null && v !== ''))
  writeUrl()
}
export function useQuery(key, def) {
  const parse = (v) => (v == null ? def : typeof def === 'number' ? (Number.isFinite(Number(v)) ? Number(v) : def) : typeof def === 'boolean' ? v === '1' : v)
  return computed({
    get: () => parse(ui.q[key]),
    set: (v) => {
      const s = v === def || v == null ? undefined : typeof v === 'boolean' ? (v ? '1' : undefined) : String(v)
      if (ui.q[key] === s) return
      const q = { ...ui.q }
      if (s === undefined) delete q[key]
      else q[key] = s
      ui.q = q
      writeUrl()
    },
  })
}
