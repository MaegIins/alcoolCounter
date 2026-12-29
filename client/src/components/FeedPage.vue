<script setup>
// Activité : les dernières consos de la bande (ou les miennes en solo), notes, avis et photos.
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { api } from '../api'
import { ui, openLog, takeScroll, setQuery } from '../nav'
import LogCard from './LogCard.vue'
import BadgeCard from './BadgeCard.vue'
import PauseCard from './PauseCard.vue'

const props = defineProps({ me: Object, colors: Object, solo: Boolean, group: [Number, String] })
// Fil de la bande, ou des gens que je suis (retenu sur l'appareil ; en solo, les abonnements)
// Dans l'URL (?fil=abonnements / ?fil=bande) ; sans, le dernier choisi sur l'appareil. En solo : les abonnements.
let storedScope = (() => { try { return localStorage.getItem('feed-scope') || 'band' } catch { return 'band' } })()
const FIL = { band: 'bande', follow: 'abonnements' }
const scope = computed({
  get: () => (props.solo ? 'follow' : ui.q.fil === 'abonnements' ? 'follow' : ui.q.fil === 'bande' ? 'band' : storedScope),
  set: (v) => {
    if (v === scope.value) return
    storedScope = v
    setQuery({ fil: FIL[v] })
  },
})
const q = () => (scope.value === 'follow' ? '&scope=follow' : '')
const emit = defineEmits(['groups'])

// Ce qui est déjà chargé reste en mémoire le temps de la visite (par bande et par fil) : en revenant d'une conso,
// on retrouve la liste entière, là où on l'avait laissée.
const cacheKey = () => `${props.group}|${scope.value}`
const cached = cache.get(cacheKey())
const items = ref(cached?.items ?? [])
const next = ref(cached?.next ?? null)
const loaded = ref(!!cached)
const loadingMore = ref(false)
// Animation d'arrivée : seulement pour les nouveautés en haut, pas pour la suite chargée en bas (« Voir plus »)
const animate = ref(true)
const save = () => cache.set(cacheKey(), { items: items.value, next: next.value })

// Recharger (après une modif, au retour dans l'appli…) sans perdre ce qui est chargé : la première page remplace
// le haut de la liste (nouveautés, likes à jour, consos supprimées), la suite déjà chargée reste en dessous.
// Les éléments gardent leur clé : rien ne bouge à l'écran, sauf ce qui arrive en haut.
// Réponses arrivées en retard : celle d'un autre fil (changé pendant le chargement) ou d'un rechargement dépassé par un
// plus récent est ignorée, sinon elle se mêlerait à la liste (et au cache) du fil affiché.
let gen = 0 // change avec le fil
let loadSeq = 0
async function load({ reset = false } = {}) {
  const g = gen
  const s = ++loadSeq
  const feed = await api(`/feed?limit=20${q()}`).catch(() => null)
  if (g !== gen || s !== loadSeq) return
  if (feed) {
    const fresh = feed.items
    const seen = new Set(fresh.map((i) => i.id))
    // La première page couvre tout jusqu'à son dernier élément (tout, s'il n'y a pas de suite)
    const cutoff = feed.next ? fresh.at(-1).at : -Infinity
    const older = reset ? [] : items.value.filter((i) => i.at <= cutoff && !seen.has(i.id))
    items.value = [...fresh, ...older]
    next.value = older.length ? next.value : feed.next
    save()
  }
  loaded.value = true
  await nextTick()
  nearEnd() && more() // la première page ne remplit pas l'écran : la suite sans attendre de défiler
}
watch(() => ui.refresh, () => load())
watch(scope, (v) => {
  gen++
  loadingMore.value = false
  try { localStorage.setItem('feed-scope', v) } catch {}
  const c = cache.get(cacheKey())
  items.value = c?.items ?? []
  next.value = c?.next ?? null
  load({ reset: !c })
})
onMounted(async () => {
  // Retour arrière vers l'activité : la liste en mémoire est déjà affichée, on remet le défilement où il était
  const y = takeScroll()
  if (cached && y) {
    await nextTick()
    window.scrollTo({ top: y })
  }
  load({ reset: !cached })
})

async function more() {
  if (!next.value || loadingMore.value) return
  loadingMore.value = true
  const g = gen
  try {
    const feed = await api(`/feed?limit=20&before=${next.value}${q()}`)
    if (g !== gen) return
    const seen = new Set(items.value.map((i) => i.id))
    animate.value = false
    items.value = [...items.value, ...feed.items.filter((i) => !seen.has(i.id))]
    next.value = feed.next
    save()
    await nextTick()
    animate.value = true
  } finally {
    if (g === gen) loadingMore.value = false
  }
  if (g === gen && nearEnd()) more() // page courte, ou défilement rapide : la suite tout de suite
}

// Chargement au fil du défilement : la suite arrive quand on approche du bas (un écran avant).
// Le repère sous la liste ne sert pas d'ancre de défilement au navigateur (overflow-anchor: none) : la suite s'insère
// au-dessus de lui, Chrome doit se caler sur ce qu'on est en train de lire.
const sentinel = ref(null)
const nearEnd = () => !!sentinel.value && sentinel.value.getBoundingClientRect().top < window.innerHeight * 2
let observer = null
onMounted(() => {
  observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more(), { rootMargin: '0px 0px 100% 0px' })
  if (sentinel.value) observer.observe(sentinel.value)
})
onBeforeUnmount(() => observer?.disconnect())

</script>

<script>
// Fils déjà chargés, par bande et par fil (« band » / « follow ») : partagé entre les montages de la page
const cache = new Map()
</script>

<template>
  <div class="space-y-8">

    <!-- Activité -->
    <section>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-display text-2xl">Activité</h2>
        <div class="flex rounded-full bg-white/5 p-1">
          <button v-if="!solo" class="seg" :aria-pressed="scope === 'band'" @click="scope = 'band'">Ma bande</button>
          <button class="seg" :aria-pressed="scope === 'follow'" @click="scope = 'follow'">Abonnements</button>
        </div>
      </div>
      <p class="mt-1 mb-2 text-sm text-muted">Les derniers verres, avec les notes, les avis et les photos, et les succès débloqués. Touche une boisson pour sa fiche.<template v-if="scope === 'follow'"> Suis des gens depuis la recherche ou leur profil.</template></p>
      <div v-if="loaded && !items.length" class="py-12 text-center">
        <p class="text-muted">Rien pour l'instant.</p>
        <button class="mt-3 font-semibold text-hi hover:underline" @click="openLog()">Ajoute ton premier verre</button>
      </div>
      <TransitionGroup tag="div" :name="animate ? 'item' : 'none'" class="divide-y divide-white/5 lg:grid lg:grid-cols-2 lg:gap-x-10 lg:divide-y-0 lg:[&>*]:border-b lg:[&>*]:border-white/5">
        <template v-for="l in items" :key="l.id">
          <BadgeCard v-if="l.kind === 'badges'" :item="l" :me="me" :colors="colors" />
          <PauseCard v-else-if="l.kind?.startsWith('pause_')" :item="l" :me="me" :colors="colors" />
          <LogCard v-else :log="l" :me="me" :colors="colors" />
        </template>
      </TransitionGroup>
      <div ref="sentinel" style="overflow-anchor: none">
        <button v-if="next" class="btn btn-ghost mt-4 w-full py-2.5 text-sm font-medium" :disabled="loadingMore" @click="more">
          {{ loadingMore ? 'Chargement…' : 'Voir plus' }}
        </button>
      </div>
      <p v-if="solo && items.length" class="mt-6 text-center text-sm text-faint">
        Dans une bande, tu verrais aussi ce que boivent tes potes.
      </p>
    </section>
  </div>
</template>
