<script setup lang="ts">
import { computed } from 'vue';
import { renderMarkdown } from '../utils/markdown';

const props = defineProps<{ text: string }>();

// renderMarkdown 内部已做全量 HTML 转义与链接协议白名单，可安全用于 v-html
const html = computed(() => renderMarkdown(props.text || ''));
</script>

<template>
  <div class="md" v-html="html" />
</template>
