<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{ text: string }>();

const URL_RE = /https?:\/\/[^\s<>"']+/g;

interface Seg { kind: 'text' | 'link'; value: string; href?: string }

function trimUrl(raw: string): { href: string; tail: string } {
  // 把链接末尾常见的句读/括号剥离，避免把标点算进链接
  const m = raw.match(/^(.*?)([.,;:!?，。；：！？]+)?$/s);
  let href = m?.[1] || raw;
  let tail = m?.[2] || '';
  // 末尾不成对的右括号还给文本
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (href.endsWith(close) && (href.split(open).length - 1) < (href.split(close).length - 1)) {
      href = href.slice(0, -1);
      tail = close + tail;
    }
  }
  return { href, tail };
}

const segments = computed<Seg[]>(() => {
  const text = props.text || '';
  const out: Seg[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ kind: 'text', value: text.slice(last, idx) });
    const { href, tail } = trimUrl(m[0]);
    out.push({ kind: 'link', value: href, href });
    if (tail) out.push({ kind: 'text', value: tail });
    last = idx + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', value: text.slice(last) });
  return out;
});

const copied = ref('');

async function copyLink(href: string) {
  try {
    await navigator.clipboard.writeText(href);
    copied.value = href;
    setTimeout(() => { if (copied.value === href) copied.value = ''; }, 1500);
  } catch {
    // 兜底：不支持 clipboard API 时用临时 textarea
    try {
      const ta = document.createElement('textarea');
      ta.value = href;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      copied.value = href;
      setTimeout(() => { if (copied.value === href) copied.value = ''; }, 1500);
    } catch {
      copied.value = '';
    }
  }
}
</script>

<template>
  <span class="link-text">
    <template v-for="(seg, i) in segments" :key="i">
      <template v-if="seg.kind === 'link'">
        <a class="msg-link" :href="seg.href" target="_blank" rel="noopener noreferrer"
          :title="`在新标签页打开 ${seg.href}`">{{ seg.value }}</a>
        <button type="button" class="link-copy" :title="copied === seg.href ? '已复制' : '复制链接'"
          :aria-label="copied === seg.href ? '已复制链接' : '复制链接'"
          @click.stop.prevent="copyLink(seg.href!)">{{ copied === seg.href ? '已复制' : '复制' }}</button>
      </template>
      <template v-else>{{ seg.value }}</template>
    </template>
  </span>
</template>
