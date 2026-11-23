<script setup>
// Dans le fil, la pause d'alcool de quelqu'un : commencée (pause_start), réussie (pause_done) ou cassée (pause_broke)
import { computed } from 'vue'
import { timeAgo, catOf } from '../api'
import { openUser, openPost } from '../nav'
import { prettyDate } from '../pause'
import Avatar from './Avatar.vue'
import Icon from './Icon.vue'

const props = defineProps({
  item: { type: Object, required: true },
  me: Object,
  colors: { type: Object, default: () => ({}) },
})
const mine = computed(() => props.item.user_id === props.me?.id)
const broke = computed(() => props.item.kind === 'pause_broke')
const failed = computed(() => broke.value || props.item.kind === 'pause_quit')
const open = () => (broke.value ? openPost(props.item.drink_id) : openUser(props.item.user_id))
const days = (n) => `${n} jour${n > 1 ? 's' : ''}`
</script>

<template>
  <article class="flex gap-3.5 py-4">
    <button
      class="flex h-16 w-16 shrink-0 items-center justify-center self-start rounded-md text-2xl"
      :class="failed ? 'bg-alert/15 text-alert' : 'bg-sobre/15 text-sobre'"
      :aria-label="broke ? 'Voir le verre' : `Profil de ${item.user_name}`"
      @click="open"
    >
      <Icon :name="item.kind === 'pause_done' ? 'fa-trophy' : 'fa-seedling'" />
    </button>
    <div class="min-w-0 flex-1">
      <div class="mb-1 flex items-center gap-2 text-sm">
        <button class="flex min-w-0 items-center gap-2 hover:text-ink" @click="openUser(item.user_id)">
          <Avatar :user="{ id: item.user_id, name: item.user_name, avatar_v: item.avatar_v }" :color="colors[item.user_id]" :size="20" />
          <span class="truncate font-semibold">{{ mine ? 'Toi' : item.user_name }}</span>
        </button>
        <span class="shrink-0 text-faint">{{ timeAgo(item.at) }}</span>
      </div>
      <template v-if="item.kind === 'pause_start'">
        <p class="font-bold text-sobre">{{ mine ? 'te mets' : 'se met' }} au vert pour {{ days(item.total) }}</p>
        <p class="mt-0.5 text-sm text-muted">Pas d’alcool jusqu’au {{ prettyDate(item.until) }} inclus. {{ mine ? 'Tiens bon !' : 'Un peu de soutien ?' }}</p>
      </template>
      <template v-else-if="item.kind === 'pause_done'">
        <p class="font-bold text-sobre">{{ mine ? 'as tenu' : 'a tenu' }} {{ days(item.total) }} sans alcool</p>
        <p class="mt-0.5 text-sm text-muted">Pause réussie, sans craquer une seule fois. Respect.</p>
      </template>
      <template v-else-if="item.kind === 'pause_quit'">
        <p class="font-bold text-alert">{{ mine ? 'as abandonné' : 'a abandonné' }} {{ mine ? 'ta' : 'sa' }} pause au jour {{ item.n }} sur {{ item.total }}</p>
        <p v-if="item.n > 1" class="mt-0.5 text-sm text-muted">{{ days(item.n - 1) }} tenu{{ item.n > 2 ? 's' : '' }} quand même.</p>
      </template>
      <template v-else>
        <p class="font-bold text-alert">{{ mine ? 'as craqué' : 'a craqué' }} au jour {{ item.n }} sur {{ item.total }} de {{ mine ? 'ta' : 'sa' }} pause</p>
        <button class="mt-0.5 text-left text-sm text-muted hover:underline" @click="openPost(item.drink_id)">
          La faute à : <span class="font-semibold" :style="{ color: catOf(item.drink_cat).hex }">{{ item.drink_name }}</span>
          <template v-if="item.n > 1"> · {{ days(item.n - 1) }} tenu{{ item.n > 2 ? 's' : '' }}</template>
        </button>
      </template>
    </div>
  </article>
</template>
