<script setup>
// Résumé d'une soirée passée de la bande (/soiree/:day) : les chiffres de la soirée, le classement, l'heure par heure,
// les boissons, les lieux, et toutes les photos en bas. Tout est calculé ici à partir des consos de la soirée.
import { ref, computed, watch } from 'vue'
import { api, ALCO_CATS, CATS, catOf, num, fmt, round1, prettyDay, photoUrl, starsText } from '../api'
import { ui, goBack, openUser, openPost, openPlace, openProduct } from '../nav'
import Avatar from './Avatar.vue'
import Icon from './Icon.vue'

const props = defineProps({
  day: { type: String, required: true },
  me: Object,
  colors: { type: Object, default: () => ({}) },
})
const data = ref(null)
const error = ref('')

async function load() {
  try {
    data.value = await api(`/night?day=${props.day}`)
    error.value = ''
  } catch (e) {
    error.value = e.message
  }
}
watch(() => [props.day, ui.refresh], load, { immediate: true })

const logs = computed(() => data.value?.logs ?? [])
const alco = computed(() => logs.value.filter((d) => d.abv > 0))
const units = computed(() => round1(alco.value.reduce((s, d) => s + d.units, 0)))
const caffeine = computed(() => logs.value.reduce((s, d) => s + (d.caffeine || 0), 0))
const eau = computed(() => (data.value?.extras ?? []).reduce((s, e) => s + e.eau, 0))
const clopes = computed(() => (data.value?.extras ?? []).reduce((s, e) => s + e.clope, 0))
const time = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`

// Chacun : verres standard par catégorie, consos, caféine ; classé comme le classement (alcool, puis caféine)
const people = computed(() => {
  const m = new Map()
  for (const d of logs.value) {
    const p = m.get(d.user_id) ?? { id: d.user_id, name: d.user_name, avatar_v: d.avatar_v, total: 0, count: 0, caffeine: 0, ...Object.fromEntries(ALCO_CATS.map((c) => [c.key, 0])) }
    if (d.abv > 0) {
      p.total += d.units
      p.count++
      if (p[d.cat] !== undefined) p[d.cat] += d.units
    }
    p.caffeine += d.caffeine || 0
    m.set(d.user_id, p)
  }
  return [...m.values()]
    .map((p) => ({ ...p, total: round1(p.total) }))
    .sort((a, b) => b.total - a.total || b.caffeine - a.caffeine || a.name.localeCompare(b.name))
})
const king = computed(() => (people.value[0]?.total > 0 ? people.value[0] : null))
const maxTotal = computed(() => Math.max(1, ...people.value.map((p) => p.total)))

// Horaires : seulement les consos saisies sur le moment (pas celles notées après coup, leur heure est fausse)
const timed = computed(() => logs.value.filter((d) => !d.late))
const first = computed(() => timed.value[0] ?? null)
const last = computed(() => timed.value.at(-1) ?? null)
const duration = computed(() => {
  if (!first.value || first.value === last.value) return ''
  const min = Math.round((last.value.at - first.value.at) / 60e3)
  const h = Math.floor(min / 60)
  return h ? `${h} h ${String(min % 60).padStart(2, '0')}` : `${min} min`
})
// Heure par heure, de la première à la dernière (la journée court de 6h à 6h : 2h du matin vient après 23h)
const hours = computed(() => {
  if (!timed.value.length) return []
  const slot = (d) => (new Date(d.at).getHours() - 6 + 24) % 24
  const counts = new Map()
  for (const d of timed.value) counts.set(slot(d), (counts.get(slot(d)) ?? 0) + 1)
  const lo = Math.min(...counts.keys())
  const hi = Math.max(...counts.keys())
  return Array.from({ length: hi - lo + 1 }, (_, i) => ({ h: (lo + i + 6) % 24, n: counts.get(lo + i) ?? 0 }))
})
const maxHour = computed(() => Math.max(1, ...hours.value.map((h) => h.n)))
const rush = computed(() => (hours.value.length > 1 ? hours.value.reduce((a, b) => (b.n > a.n ? b : a)) : null))

// Par catégorie : verres standard (alcool) et nombre de consos (tout)
const byCat = computed(() =>
  CATS.map((c) => {
    const ds = logs.value.filter((d) => d.cat === c.key)
    return { ...c, n: ds.length, units: round1(ds.reduce((s, d) => s + (d.abv > 0 ? d.units : 0), 0)) }
  }).filter((c) => c.n)
)

// Les boissons de la soirée, de la plus commandée à la moins
const top = computed(() => {
  const m = new Map()
  for (const d of logs.value) {
    const k = d.product_id ? `p${d.product_id}` : `${d.name}|${d.cat}`
    const t = m.get(k) ?? { key: k, name: d.name, cat: d.cat, product_id: d.product_id, n: 0, who: new Set() }
    t.n++
    t.who.add(d.user_id)
    m.set(k, t)
  }
  return [...m.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 5)
})
const places = computed(() => {
  const m = new Map()
  for (const d of logs.value) {
    if (!d.place_id) continue
    const p = m.get(d.place_id) ?? { id: d.place_id, name: d.place, n: 0 }
    p.n++
    m.set(d.place_id, p)
  }
  return [...m.values()].sort((a, b) => b.n - a.n)
})

// Les records de la soirée
const best = computed(() => logs.value.filter((d) => d.rating).sort((a, b) => b.rating - a.rating || a.at - b.at)[0] ?? null)
const liked = computed(() => logs.value.filter((d) => d.likes).sort((a, b) => b.likes - a.likes || b.comments - a.comments)[0] ?? null)
const talked = computed(() => logs.value.filter((d) => d.comments).sort((a, b) => b.comments - a.comments)[0] ?? null)
const strongest = computed(() => alco.value.slice().sort((a, b) => b.abv - a.abv || b.units - a.units)[0] ?? null)
const records = computed(() => [
  best.value && { icon: 'fa-star', label: 'Le mieux noté', d: best.value, val: starsText(best.value.rating) },
  liked.value && { icon: 'fa-heart', label: 'Le plus liké', d: liked.value, val: plural(liked.value.likes, 'like') },
  talked.value && talked.value !== liked.value && { icon: 'fa-comment', label: 'Le plus commenté', d: talked.value, val: plural(talked.value.comments, 'commentaire') },
  strongest.value && { icon: 'fa-fire', label: 'Le plus fort', d: strongest.value, val: `${num(strongest.value.abv)}°` },
].filter(Boolean))

const photos = computed(() => logs.value.filter((d) => d.photo_key))
const who = (id, name) => (id === props.me?.id ? 'toi' : name)
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-10">
    <div>
      <button class="mb-4 text-sm font-semibold text-muted hover:text-hi" @click="goBack"><Icon name="back" /> Retour</button>
      <p class="kicker">{{ data?.group ?? 'La bande' }}</p>
      <h2 class="font-display text-3xl first-letter:uppercase">Résumé de la soirée</h2>
      <p class="mt-1 text-muted first-letter:uppercase">{{ prettyDay(day) }}</p>
    </div>

    <p v-if="error" class="rounded-xl bg-alert px-4 py-2.5 text-sm font-semibold text-white">{{ error }}</p>
    <div v-else-if="!data" class="py-20 text-center text-muted">Chargement…</div>
    <p v-else-if="!logs.length" class="py-16 text-center text-muted">Personne n'a rien bu ce soir-là.</p>

    <template v-else>
      <!-- Les chiffres -->
      <section class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div class="tile p-4">
          <span class="block font-display text-3xl tabular-nums neon">{{ num(units) }}</span>
          <span class="text-sm text-muted">verre{{ units >= 2 ? 's' : '' }} standard · {{ Math.round(units * 10) }} g</span>
        </div>
        <div class="tile p-4">
          <span class="block font-display text-3xl tabular-nums">{{ logs.length }}</span>
          <span class="text-sm text-muted">conso{{ logs.length > 1 ? 's' : '' }} · {{ plural(people.length, 'personne') }}</span>
        </div>
        <div class="tile p-4">
          <span class="block font-display text-3xl tabular-nums">{{ duration || '–' }}</span>
          <span class="text-sm text-muted">
            <template v-if="first && duration">de {{ time(first.at) }} à {{ time(last.at) }}</template>
            <template v-else>de soirée</template>
          </span>
        </div>
        <div class="tile p-4">
          <span class="block font-display text-3xl tabular-nums text-caf">{{ caffeine }}<small class="text-base"> mg</small></span>
          <span class="text-sm text-muted">de caféine</span>
        </div>
      </section>
      <p v-if="eau || clopes" class="-mt-6 flex flex-wrap gap-x-4 text-sm text-muted">
        <span v-if="eau"><Icon name="water" class="text-fort" /> {{ plural(eau, 'verre') }} d'eau</span>
        <span v-if="clopes"><Icon name="smoke" /> {{ plural(clopes, 'clope') }}</span>
      </p>

      <!-- Le roi de la soirée et le classement -->
      <section class="space-y-4">
        <h3 class="font-display text-2xl">Le classement</h3>
        <button v-if="king" class="box lift flex w-full items-center gap-4 p-4 text-left" @click="openUser(king.id)">
          <Avatar :user="king" :color="colors[king.id]" :size="64" class="rounded-full" />
          <span class="min-w-0 flex-1">
            <span class="kicker"><Icon name="crown" class="text-hi" /> {{ king.id === me?.id ? 'Tu as gagné la soirée' : 'Roi de la soirée' }}</span>
            <span class="block truncate text-xl font-bold">{{ king.name }}</span>
            <span class="text-sm text-muted">{{ fmt(king.total) }} en {{ plural(king.count, 'verre') }}</span>
          </span>
          <span class="font-display text-3xl tabular-nums neon">{{ num(king.total) }}</span>
        </button>
        <ol class="box divide-y divide-white/5">
          <li v-for="(p, i) in people" :key="p.id">
            <button class="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-white/5" :class="p.id === me?.id && 'bg-hi/10'" @click="openUser(p.id)">
              <span class="w-6 text-center font-display text-lg tabular-nums text-muted">{{ i + 1 }}</span>
              <Avatar :user="p" :color="colors[p.id]" :size="36" class="rounded-full" />
              <span class="min-w-0 flex-1">
                <span class="block truncate font-bold">{{ p.name }}<span v-if="p.id === me?.id" class="ml-2 text-sm font-semibold text-hi">toi</span></span>
                <span v-if="p.total" class="mt-1 flex h-1.5 gap-px overflow-hidden rounded-full bg-white/5">
                  <span v-for="c in ALCO_CATS" :key="c.key" :class="c.color" class="h-full" :style="{ width: `${(p[c.key] / maxTotal) * 100}%` }" :data-tip="`${c.label} : ${fmt(p[c.key])}`" />
                </span>
                <span v-else class="text-sm text-caf">{{ p.caffeine }} mg de caféine</span>
              </span>
              <span v-if="p.total" class="text-right">
                <span class="block font-display text-xl leading-none tabular-nums">{{ num(p.total) }}</span>
                <span class="text-xs text-muted">{{ plural(p.count, 'verre') }}</span>
              </span>
            </button>
          </li>
        </ol>
      </section>

      <!-- Heure par heure -->
      <section v-if="hours.length > 1" class="space-y-4">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="font-display text-2xl">Heure par heure</h3>
          <span v-if="rush" class="text-sm text-muted">Le coup de feu : {{ rush.h }}h ({{ plural(rush.n, 'conso') }})</span>
        </div>
        <div class="box flex h-40 items-end gap-1 px-3 pt-4 pb-2">
          <div v-for="h in hours" :key="h.h" class="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
            <span v-if="h.n" class="text-xs tabular-nums text-muted">{{ h.n }}</span>
            <span class="w-full rounded-t" :class="h === rush ? 'bg-hi' : 'bg-hi/40'" :style="{ height: `${(h.n / maxHour) * 100}%`, minHeight: h.n ? '4px' : '0' }" />
            <span class="text-[10px] text-muted tabular-nums">{{ h.h }}h</span>
          </div>
        </div>
        <p v-if="first" class="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
          <span><Icon name="fa-flag-checkered" /> Premier verre : <b class="text-ink">{{ first.name }}</b> par {{ who(first.user_id, first.user_name) }} à {{ time(first.at) }}</span>
          <span v-if="last !== first"><Icon name="fa-moon" /> Dernier : <b class="text-ink">{{ last.name }}</b> par {{ who(last.user_id, last.user_name) }} à {{ time(last.at) }}</span>
        </p>
      </section>

      <!-- Ce qu'on a bu -->
      <section class="space-y-4">
        <h3 class="font-display text-2xl">Ce qu'on a bu</h3>
        <div v-if="units" class="flex h-3 gap-px overflow-hidden rounded-full bg-white/5">
          <span v-for="c in byCat.filter((c) => c.units)" :key="c.key" :class="c.color" :style="{ width: `${(c.units / units) * 100}%` }" :data-tip="`${c.label} : ${fmt(c.units)}`" />
        </div>
        <div class="flex flex-wrap gap-2">
          <span v-for="c in byCat" :key="c.key" class="flex items-center gap-1.5 rounded-full bg-white/5 px-3 py-1 text-sm">
            <span class="h-2 w-2 rounded-full" :class="c.color" />{{ c.label }} <b class="tabular-nums">{{ c.n }}</b>
          </span>
        </div>
        <ol class="box divide-y divide-white/5">
          <li v-for="(t, i) in top" :key="t.key">
            <component
              :is="t.product_id ? 'button' : 'div'"
              class="flex w-full items-center gap-3 px-4 py-3 text-left"
              :class="t.product_id && 'hover:bg-white/5'"
              @click="t.product_id && openProduct(t.product_id)"
            >
              <span class="w-6 text-center font-display text-lg text-muted">{{ i + 1 }}</span>
              <Icon :name="catOf(t.cat).fa" class="w-5 text-center text-muted" />
              <span class="min-w-0 flex-1 truncate font-bold">{{ t.name }}</span>
              <span class="shrink-0 text-sm text-muted">×{{ t.n }}<template v-if="t.who.size > 1"> · {{ t.who.size }} pers.</template></span>
            </component>
          </li>
        </ol>
      </section>

      <!-- Les records -->
      <section v-if="records.length" class="space-y-4">
        <h3 class="font-display text-2xl">Les records</h3>
        <div class="grid gap-3 sm:grid-cols-2">
          <button v-for="r in records" :key="r.label" class="tile lift flex items-center gap-3 p-4 text-left" @click="openPost(r.d.id)">
            <Icon :name="r.icon" class="text-xl text-hi" />
            <span class="min-w-0 flex-1">
              <span class="kicker">{{ r.label }}</span>
              <span class="block truncate font-bold">{{ r.d.name }}</span>
              <span class="text-sm text-muted">{{ who(r.d.user_id, r.d.user_name) }} · {{ r.val }}</span>
            </span>
          </button>
        </div>
      </section>

      <!-- Les lieux -->
      <section v-if="places.length" class="space-y-4">
        <h3 class="font-display text-2xl">Où on était</h3>
        <div class="flex flex-wrap gap-2">
          <button v-for="p in places" :key="p.id" class="flex items-center gap-1.5 rounded-full bg-white/5 px-3 py-1.5 text-sm font-semibold hover:bg-white/10" @click="openPlace(p.id)">
            <Icon name="fa-location-dot" class="text-hi" /> {{ p.name }} <span class="text-muted">×{{ p.n }}</span>
          </button>
        </div>
      </section>

      <!-- Les photos -->
      <section class="space-y-4">
        <h3 class="font-display text-2xl">Les photos <span v-if="photos.length" class="text-muted">({{ photos.length }})</span></h3>
        <p v-if="!photos.length" class="text-muted">Pas une seule photo ce soir-là.</p>
        <div v-else class="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <button
            v-for="d in photos"
            :key="d.id"
            class="lift group relative aspect-square overflow-hidden rounded-lg bg-white/5"
            :aria-label="`${d.name} par ${d.user_name}`"
            @click="openPost(d.id)"
          >
            <img :src="photoUrl(d.photo_key)" :alt="d.name" class="h-full w-full object-cover" loading="lazy" />
            <span class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2 pt-6 pb-1.5 text-left text-xs text-white">
              <b class="block truncate">{{ d.name }}</b>
              <span class="block truncate opacity-80">{{ d.user_name }}<template v-if="!d.late"> · {{ time(d.at) }}</template></span>
            </span>
          </button>
        </div>
      </section>
    </template>
  </div>
</template>
