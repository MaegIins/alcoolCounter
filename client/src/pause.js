// Pause d'alcool : du jour `from` au jour `until` inclus (journées YYYY-MM-DD, la soirée court jusqu'à 6h)
import { today } from './api'
import { ask, toast } from './juice'

// Jusqu'à 1,2 % : « sans alcool » (comme le serveur) ; une bière sans alcool ne casse pas une pause
export const SANS_ALCOOL = 1.2

const dayMs = (day) => Date.parse(`${day}T00:00:00Z`)
/** Nombre de jours de `a` à `b` (b - a) */
export const daysBetween = (a, b) => Math.round((dayMs(b) - dayMs(a)) / 864e5)

/** État d'une pause { from, until } pour une journée : null si finie, sinon jour n / total, jours restants */
export function pauseState(pause, day = today()) {
  if (!pause?.until || pause.until < day) return null
  const total = daysBetween(pause.from, pause.until) + 1
  if (pause.from > day) return { upcoming: true, total, left: total, n: 0 }
  return { upcoming: false, total, n: daysBetween(pause.from, day) + 1, left: daysBetween(day, pause.until) + 1 }
}
export const pauseOf = (me) => (me?.pause_until ? { from: me.pause_from, until: me.pause_until } : null)

export const prettyDate = (day) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })
}

/** Verre d'alcool noté pendant ma pause : on demande d'abord. true = on note quand même */
export async function confirmPauseBreak(me, { day = today(), abv = 0 } = {}) {
  const pause = pauseOf(me)
  if (!(abv > SANS_ALCOOL) || !pause || day < pause.from || day > pause.until) return true
  const s = pauseState(pause, day)
  return ask({
    icon: 'fa-seedling',
    title: 'Tu es au vert !',
    message: `Jour ${s.n} sur ${s.total}, jusqu’au ${prettyDate(pause.until)}. Si tu craques, ta pause s’arrête${me.pause_private ? '' : ' et ta bande le verra'}.`,
    confirm: 'Oui, je craque',
    cancel: 'Non, je tiens bon',
  })
}

/** Le serveur a arrêté ma pause (row.pause_broke) : on la retire de mon profil local, on le dit.
 * Renvoie de quoi la remettre si le verre est annulé (le serveur la fait reprendre de lui-même). */
export function onPauseBroke(me, row) {
  if (!row?.pause_broke || !me) return () => {}
  const before = { pause_from: me.pause_from, pause_until: me.pause_until, pause_private: me.pause_private }
  // me est l'objet réactif de l'appli : on le modifie sur place, comme une mise à jour du profil
  Object.assign(me, { pause_from: null, pause_until: null })
  const { n, total } = row.pause_broke
  setTimeout(() => toast(`Pause arrêtée au jour ${n} sur ${total}${n > 1 ? ` : ${n - 1} jour${n > 2 ? 's' : ''} tenu${n > 2 ? 's' : ''}` : ''}`, { icon: 'fa-seedling', ms: 4000 }), 1200)
  return () => Object.assign(me, before)
}
