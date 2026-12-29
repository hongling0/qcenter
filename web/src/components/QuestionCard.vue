<script setup lang="ts">
import { computed } from 'vue';
import { useChatStore, type Message } from '../stores/chat';
import LinkText from './LinkText.vue';
import MarkdownText from './MarkdownText.vue';

const props = defineProps<{ message: Message }>();
const store = useChatStore();

const question = computed(() => store.questionsById[props.message.questionId || '']);
const assignee = computed(() =>
  store.principals.find((p) => p.id === question.value?.assigneeId) ?? null,
);
const isAgentTask = computed(() => !!assignee.value?.scopes?.includes('agent:execute'));
const assigneeLabel = computed(() => {
  if (assignee.value) {
    return isAgentTask.value
      ? `可执行 · ${assignee.value.name}`
      : `仅查看 · ${assignee.value.name}`;
  }
  // 处理人已被删除/停用时 principals 里查不到，用详情接口带回的名字兜底
  if (question.value?.assigneeName) return question.value.assigneeName;
  return '未分配';
});
const publisherLabel = computed(() => {
  const q = question.value;
  if (q?.createdByName) return q.createdByName;
  const fromPrincipals = q?.createdBy
    ? store.principals.find((p) => p.id === q.createdBy)?.name
    : null;
  return fromPrincipals
    || (typeof props.message.content?.createdByName === 'string' ? props.message.content.createdByName : '')
    || '未知';
});
const description = computed(() => {
  const v = question.value?.payload?.description;
  return typeof v === 'string' ? v : '';
});
const contextItems = computed(() =>
  Object.entries(question.value?.payload || {})
    .filter(([k]) => k !== 'source' && k !== 'description')
    .map(([k, v]) => [k, String(v)]),
);
</script>

<template>
  <div class="card question-card">
    <div class="card-head">
      <span class="badge">问题卡片</span>
      <span class="meta">{{ message.content.questionId }} · v{{ question?.version ?? 0 }}</span>
      <span class="status">{{ question?.status }}</span>
    </div>
    <h3><LinkText :text="message.content.title || question?.snapshot?.title || ''" /></h3>
    <p class="sub">发布者：{{ publisherLabel }} · 处理人：{{ assigneeLabel }} · 优先级 {{ question?.priority ?? 0 }}</p>
    <div v-if="description" class="desc"><MarkdownText :text="description" /></div>
    <div v-if="contextItems.length" class="context">
      <span v-for="[k, v] in contextItems" :key="k" class="kv">{{ k }}: <LinkText :text="v" /></span>
    </div>
  </div>
</template>
