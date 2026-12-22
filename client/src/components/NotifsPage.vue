<script setup>
// Mes notifs : likes, commentaires, réponses, nouveaux abonnés et demandes d'abonnement (profil privé), succès débloqués,
// invitations dans un logis. Ouvrir la page les marque comme lues
// (les nouvelles restent surlignées le temps de la visite).
import { ref, onMounted } from 'vue'
import { toast } from '../juice'
import { api, catOf, timeAgo } from '../api'
import { goBack, openPost, openUser, openPlace } from '../nav'
import { notifs } from '../notifs'
import Avatar from './Avatar.vue'
import Icon from './Icon.vue'
import PushCard from './PushCard.vue'

defineProps({ colors: { type: Object, default: () => ({}) }, me: { type: Object, default: null } })
const items = ref(null)
const next = ref(null)
const loading = ref(false)

async function load(more = false) {
  loading.value = true
  try {
    const r = await api(`/notifications${more && next.value ? `?before=${next.value}` : ''}`)
    items.value = more ? [...items.value, ...r.items] : r.items
    next.value = r.next
  } catch {
    items.value ??= []
  } finally {
    loading.value = false
  }
}
onMounted(async () => {
  await load()
  if (items.value.some((n) => !n.read)) await api('/notifications/read', { method: 'POST' }).catch(() => {})
  notifs.unread = 0
})

const KINDS = {
  like: { icon: 'fa-heart', color: 'text-neon', text: 'a liké ta conso' },
  comment: { icon: 'fa-comment', color: 'text-hi', text: 'a commenté ta conso' },
  reply: { icon: 'fa-comments', color: 'text-fort', text: 'a aussi commenté' },
  comment_like: { icon: 'fa-heart', color: 'text-neon', text: 'a liké ton commentaire' },
  follow: { icon: 'fa-user-plus', color: 'text-cocktail', text: 'te suit' },
  follow_request: { icon: 'fa-user-clock', color: 'text-hi', text: 'veut te suivre' },
  follow_accept: { icon: 'fa-user-check', color: 'text-cocktail', text: 'a accepté ta demande d’abonnement' },
  badge: { icon: 'fa-trophy', color: 'text-hi', text: '' },
  title: { icon: 'fa-tag', color: 'text-hi', text: '' },
  admin_edit: { icon: 'fa-pen', color: 'text-hi', text: 'a corrigé ta conso' },
  admin_delete: { icon: 'fa-trash', color: 'text-alert', text: 'a supprimé ta conso' },
  pause_broke: { icon: 'fa-seedling', color: 'text-alert', text: 'a craqué pendant sa pause' },
  pause_quit: { icon: 'fa-seedling', color: 'text-alert', text: 'a abandonné sa pause' },
  home_invite: { icon: 'fa-house-user', color: 'text-hi', text: 't’invite dans son logis' },
  home_accept: { icon: 'fa-house-user', color: 'text-cocktail', text: 'a rejoint ton logis' },
}
// Demande d'abonnement : accepter (elle devient « te suit ») ou refuser (elle disparaît)
const answering = ref(null)
async function answer(n, ok) {
  answering.value = n.id
  try {
    await api(`/me/follow-requests/${n.actor_id}`, { method: ok ? 'POST' : 'DELETE' })
    if (ok) n.kind = 'follow'
    else items.value = items.value.filter((x) => x.id !== n.id)
  } catch (e) {
    toast(e.message)
    if (e.status === 404) items.value = items.value.filter((x) => x.id !== n.id) // déjà annulée
  } finally {
    answering.value = null
  }
}
// Invitation dans un logis : accepter (en fusionnant ou non mes verres « Chez moi ») ou refuser
const merge = ref({}) // id de notif → case « fusionner » (cochée d'office)
async function answerHome(n, ok) {
  answering.value = n.id
  try {
    if (ok) {
      const r = await api(`/home/invites/from/${n.actor_id}/accept`, { method: 'POST', body: { merge: n.home_drinks > 0 && merge.value[n.id] !== false } })
      items.value = items.value.filter((x) => x.id !== n.id)
      toast('Bienvenue chez vous !')
      openPlace(r.place_id)
    } else {
      await api(`/home/invites/from/${n.actor_id}`, { method: 'DELETE' })
      items.value = items.value.filter((x) => x.id !== n.id)
    }
  } catch (e) {
    toast(e.message)
    if (e.status === 404) items.value = items.value.filter((x) => x.id !== n.id) // annulée entre-temps
  } finally {
    answering.value = null
  }
}
const kindOf = (n) => KINDS[n.kind] ?? { icon: 'fa-bell', color: 'text-muted', text: '' }
const open = (n) => (n.kind === 'badge' || n.kind === 'title' ? openUser(n.actor_id, { tab: 'badges' }) : n.drink_id ? openPost(n.drink_id) : openUser(n.actor_id))
</script>

<template>
  <div class="mx-auto max-w-2xl">
    <button class="mb-4 text-sm font-semibold text-muted hover:text-hi" @click="goBack"><Icon name="back" /> Retour</button>
    <h2 class="font-display text-2xl">Notifs</h2>
    <PushCard v-if="me" :me="me" compact />

    <div v-if="!items" class="py-20 text-center text-muted">Chargement…</div>
    <p v-else-if="!items.length" class="py-16 text-center text-muted">
      Rien pour l'instant. Les likes, commentaires, nouveaux abonnés, demandes d'abonnement et succès débloqués arriveront ici.
    </p>
    <ul v-else class="mt-3 divide-y divide-white/5">
      <li v-for="n in items" :key="n.id">
        <button
          class="flex w-full items-start gap-3 rounded-lg px-2 py-3 text-left hover:bg-white/5"
          :class="!n.read && 'bg-hi/[.06]'"
          @click="open(n)"
        >
          <span class="relative shrink-0">
            <span v-if="n.kind === 'badge'" class="flex h-9 w-9 items-center justify-center rounded-full bg-hi/15 text-xl">{{ n.badge?.icon ?? '🏅' }}</span>
            <span v-else-if="n.kind === 'title'" class="flex h-9 w-9 items-center justify-center rounded-full bg-hi/15 text-xl">🏷️</span>
            <Avatar v-else :user="{ id: n.actor_id, name: n.actor_name, avatar_v: n.actor_avatar_v }" :color="colors[n.actor_id]" :size="36" />
            <span class="absolute -right-1 -bottom-1 flex h-5 w-5 items-center justify-center rounded-full bg-panel text-[11px]" :class="kindOf(n).color">
              <Icon :name="kindOf(n).icon" />
            </span>
          </span>
          <span class="min-w-0 flex-1">
            <span v-if="n.kind === 'badge'" class="block">
              Succès débloqué : <b class="text-hi">{{ n.badge?.label ?? '?' }}</b>
              <span v-if="n.badge?.desc" class="block text-sm text-muted">{{ n.badge.desc }}</span>
            </span>
            <span v-else-if="n.kind === 'title'" class="block">
              Titre caché débloqué : <b class="text-hi">{{ n.title?.label ?? '?' }}</b>
              <span v-if="n.title?.how" class="block text-sm text-muted">{{ n.title.how }}</span>
            </span>
            <span v-else class="block">
              <b>{{ n.actor_name }}</b> {{ kindOf(n).text }}
              <template v-if="n.drink_name">
                : <span class="font-semibold" :style="{ color: catOf(n.drink_cat).hex }">{{ n.drink_name }}</span>
              </template>
            </span>
            <span v-if="n.detail" class="mt-0.5 block text-sm text-muted">{{ n.detail }}</span>
            <span v-if="n.comment" class="mt-0.5 line-clamp-2 block text-sm text-ink/80">« {{ n.comment }} »</span>
            <span class="text-xs text-faint">{{ timeAgo(n.at) }}</span>
          </span>
          <span v-if="!n.read" class="mt-2 h-2 w-2 shrink-0 rounded-full bg-hi" aria-label="Nouvelle" />
        </button>
        <div v-if="n.kind === 'home_invite'" class="space-y-2 pb-3 pl-14">
          <label v-if="n.home_drinks" class="flex items-start gap-2 text-sm text-muted">
            <input type="checkbox" class="mt-0.5 h-4 w-4 accent-[#d4bc35]" :checked="merge[n.id] !== false" @change="merge[n.id] = $event.target.checked" />
            <span>
              Les {{ n.home_drinks }} verre{{ n.home_drinks > 1 ? 's' : '' }} déjà notés chez moi passent au logis
              <span class="block text-xs text-faint">Décoche si tu déménages : ton ancien chez-toi restera à part, avec son historique.</span>
            </span>
          </label>
          <div class="flex gap-2">
            <button class="btn btn-hi px-4 py-1.5 text-sm font-bold" :disabled="answering === n.id" @click="answerHome(n, true)">Accepter</button>
            <button class="btn btn-ghost px-4 py-1.5 text-sm font-semibold" :disabled="answering === n.id" @click="answerHome(n, false)">Refuser</button>
          </div>
        </div>
        <div v-if="n.kind === 'follow_request'" class="flex gap-2 pb-3 pl-14">
          <button class="btn btn-hi px-4 py-1.5 text-sm font-bold" :disabled="answering === n.id" @click="answer(n, true)">Accepter</button>
          <button class="btn btn-ghost px-4 py-1.5 text-sm font-semibold" :disabled="answering === n.id" @click="answer(n, false)">Refuser</button>
        </div>
      </li>
    </ul>
    <button v-if="next" class="btn btn-ghost mt-4 w-full py-2.5 text-sm font-medium" :disabled="loading" @click="load(true)">
      {{ loading ? 'Chargement…' : 'Plus ancien' }}
    </button>
  </div>
</template>
