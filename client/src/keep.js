// Données d'un écran gardées en mémoire le temps de la visite (pas sur l'appareil) : en revenant sur l'écran
// (« Retour » depuis une fiche), la liste déjà chargée s'affiche tout de suite et le défilement est remis où il était.
// (Les réglages, eux, sont dans l'URL : voir useQuery dans nav.js.)
import { ref, watch, nextTick, onMounted } from 'vue'
import { takeScroll } from './nav'

const store = new Map()

/** Une ref qui reprend sa dernière valeur à chaque montage de l'écran */
export function keep(key, initial) {
  const r = ref(store.has(key) ? store.get(key) : initial)
  watch(r, (v) => store.set(key, v), { deep: true })
  return r
}
/** Déjà vu pendant cette visite (la liste gardée peut s'afficher tout de suite) */
export const kept = (key) => store.has(key)

/** Retour arrière vers cet écran : remet le défilement où il était, une fois la liste gardée affichée */
export function restoreScroll() {
  const y = takeScroll()
  if (!y) return
  onMounted(async () => {
    await nextTick()
    window.scrollTo({ top: y })
  })
}
