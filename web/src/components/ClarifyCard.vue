<script setup lang="ts">
import type { Message } from '../stores/chat';
import LinkText from './LinkText.vue';
import MarkdownText from './MarkdownText.vue';
defineProps<{ message: Message }>();
</script>

<template>
  <div class="card clarify-card">
    <div class="card-head">
      <span class="badge warn">需补充</span>
      <span class="meta">{{ message.content.questionId }}</span>
    </div>
    <MarkdownText :text="message.content.text || ''" />
    <ul v-if="message.content.errors?.length">
      <li v-for="(err, i) in message.content.errors" :key="i"><LinkText :text="err" /></li>
    </ul>
  </div>
</template>
