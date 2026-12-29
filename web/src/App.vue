<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import ClarifyCard from './components/ClarifyCard.vue';
import MarkdownText from './components/MarkdownText.vue';
import QuestionCard from './components/QuestionCard.vue';
import { useChatStore, type CenterGroup, type CenterSort, type StatusFilter, type TodoItem } from './stores/chat';

const store = useChatStore();
const form = reactive({
  title: '',
  assignee: 'auto',
  priority: 0,
  dueAt: '',
});
const description = ref('');
const extraPayloadText = ref('');
const showAdvanced = ref(false);
const messageText = ref('');
const reassignForm = reactive({ assigneeId: 'auto', reason: '' });
const authForm = reactive({ username: '', password: '', displayName: '' });
const accountForm = reactive({
  displayName: '', currentPassword: '', newPassword: '', newAgentName: '',
});
const accountMessage = ref('');
const accountCenterMessage = ref('');
const showCreateAccount = ref(false);
const createAccountForm = reactive({ username: '', displayName: '', password: '' });
const showResetPassword = ref(false);
const resetPasswordForm = reactive({ id: '', username: '', password: '' });
const showPermissions = ref(false);
const showReask = ref(false);
const reaskForm = reactive({ text: '', assigneeId: '' });
const permissionForm = reactive<{ id: string; username: string; scopes: string[] }>({
  id: '', username: '', scopes: [],
});
const permissionGroups: Array<{ key: 'account' | 'task' | 'agent'; label: string }> = [
  { key: 'account', label: '帐号管理' },
  { key: 'task', label: '任务与消息' },
  { key: 'agent', label: 'Agent 与执行' },
];
const isSelfPermissionTarget = computed(() =>
  !!store.account && permissionForm.username === store.account.username);
function permissionsOfGroup(group: 'account' | 'task' | 'agent') {
  return store.permissionCatalog.filter((p) => p.group === group);
}
let accountSearchTimer: ReturnType<typeof setTimeout> | null = null;
const accountFilters: Array<{ key: 'all' | 'active' | 'disabled'; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '启用' },
  { key: 'disabled', label: '停用' },
];

function onAccountSearchInput(e: Event) {
  const value = (e.target as HTMLInputElement).value;
  if (accountSearchTimer) clearTimeout(accountSearchTimer);
  accountSearchTimer = setTimeout(() => store.setAccountsSearch(value), 250);
}

function openCreateAccount() {
  store.error = '';
  accountCenterMessage.value = '';
  createAccountForm.username = '';
  createAccountForm.displayName = '';
  createAccountForm.password = '';
  showCreateAccount.value = true;
}

async function submitCreateAccount() {
  store.error = '';
  if (!createAccountForm.username.trim() || !createAccountForm.password) {
    store.error = '请填写用户名和密码';
    return;
  }
  if (createAccountForm.password.length < 6) {
    store.error = '密码至少 6 位';
    return;
  }
  if (await store.createAccount({
    username: createAccountForm.username,
    displayName: createAccountForm.displayName,
    password: createAccountForm.password,
  })) {
    showCreateAccount.value = false;
    accountCenterMessage.value = `账号 ${createAccountForm.username.trim().toLowerCase()} 已创建`;
  }
}

async function toggleAccountStatus(a: { id: string; username: string; status: string }) {
  const next = a.status === 'active' ? 'disabled' : 'active';
  if (next === 'disabled' && !window.confirm(`停用账号 ${a.username}？停用后该账号所有登录会话和 API Key 立即失效。`)) return;
  accountCenterMessage.value = '';
  if (await store.updateAccount(a.id, { status: next })) {
    accountCenterMessage.value = next === 'disabled'
      ? `账号 ${a.username} 已停用`
      : `账号 ${a.username} 已启用（需重新登录）`;
  }
}

async function deleteAccount(a: { id: string; username: string }) {
  if (!window.confirm(`删除账号 ${a.username}？删除后该账号立即失效且不再显示，无法恢复（历史任务与消息仍保留）。`)) return;
  accountCenterMessage.value = '';
  if (await store.deleteAccount(a.id)) {
    accountCenterMessage.value = `账号 ${a.username} 已删除`;
  }
}

function openResetPassword(a: { id: string; username: string }) {
  store.error = '';
  accountCenterMessage.value = '';
  resetPasswordForm.id = a.id;
  resetPasswordForm.username = a.username;
  resetPasswordForm.password = '';
  showResetPassword.value = true;
}

async function submitResetPassword() {
  store.error = '';
  if (resetPasswordForm.password.length < 6) {
    store.error = '新密码至少 6 位';
    return;
  }
  if (await store.resetAccountPassword(resetPasswordForm.id, resetPasswordForm.password)) {
    const name = resetPasswordForm.username;
    showResetPassword.value = false;
    accountCenterMessage.value = `账号 ${name} 的密码已重置，旧登录与旧密码立即失效`;
  }
}

function openPermissions(a: { id: string; username: string; scopes?: string[] }) {
  store.error = '';
  accountCenterMessage.value = '';
  permissionForm.id = a.id;
  permissionForm.username = a.username;
  permissionForm.scopes = [...(a.scopes || [])];
  showPermissions.value = true;
}

function togglePermissionScope(key: string, checked: boolean) {
  if (checked) {
    if (!permissionForm.scopes.includes(key)) permissionForm.scopes.push(key);
  } else {
    permissionForm.scopes = permissionForm.scopes.filter((s) => s !== key);
  }
}

async function submitPermissions() {
  store.error = '';
  if (!permissionForm.scopes.length) {
    store.error = '至少保留一项权限';
    return;
  }
  const scopeOrder = store.permissionCatalog.map((p) => p.key);
  const ordered = scopeOrder.filter((k) => permissionForm.scopes.includes(k));
  if (await store.updateAccountPermissions(permissionForm.id, ordered)) {
    const name = permissionForm.username;
    showPermissions.value = false;
    accountCenterMessage.value = `账号 ${name} 的权限已更新`;
  }
}

function fillDemo() {
  authForm.username = 'demo';
  authForm.password = 'demo1234';
}

async function submitAuth() {
  if (!authForm.username.trim() || !authForm.password) {
    store.authError = '请填写用户名和密码';
    return;
  }
  const ok = store.authMode === 'login'
    ? await store.login(authForm.username.trim(), authForm.password)
    : await store.register(authForm.username.trim(), authForm.displayName, authForm.password);
  if (ok) authForm.password = '';
}

async function openAccountModal() {
  accountForm.displayName = store.account?.displayName || '';
  accountForm.currentPassword = '';
  accountForm.newPassword = '';
  accountForm.newAgentName = '';
  accountMessage.value = '';
  await store.openAccount();
}

async function saveDisplayName() {
  if (!accountForm.displayName.trim()) {
    store.error = '显示名不能为空';
    return;
  }
  if (await store.updateProfile(accountForm.displayName)) accountMessage.value = '显示名已保存';
}

async function savePassword() {
  accountMessage.value = '';
  if (accountForm.newPassword.length < 6) {
    store.error = '新密码至少 6 位';
    return;
  }
  if (await store.changePassword(accountForm.currentPassword, accountForm.newPassword)) {
    accountForm.currentPassword = '';
    accountForm.newPassword = '';
    accountMessage.value = '密码已修改，其他设备上的登录已失效';
  }
}

async function submitCreateAgent() {
  if (!accountForm.newAgentName.trim()) {
    store.error = '请填写 Agent 名称';
    return;
  }
  if (await store.createAgent(accountForm.newAgentName)) accountForm.newAgentName = '';
}

async function copyAgentKey(value?: string) {
  try {
    await navigator.clipboard.writeText(value ?? store.newAgentKey);
    accountMessage.value = 'API Key 已复制到剪贴板';
  } catch {
    accountMessage.value = '复制失败，请手动选中复制';
  }
}

watch(() => store.selectedQuestionId, () => {
  messageText.value = '';
});

// ---- 消息流滚动：默认跟随最新消息；翻阅历史时不回弹；加载更早历史时保持阅读位置 ----
const streamRef = ref<HTMLElement | null>(null);
const stickToBottom = ref(true);
const hasUnreadBelow = ref(false);

function isNearStreamBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
}

function scrollStreamToBottom(smooth = false) {
  const el = streamRef.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  stickToBottom.value = true;
  hasUnreadBelow.value = false;
}

function onStreamScroll() {
  const el = streamRef.value;
  if (!el) return;
  stickToBottom.value = isNearStreamBottom(el);
  if (stickToBottom.value) hasUnreadBelow.value = false;
}

const streamSignature = computed(() => {
  const list = store.selectedMessages;
  return {
    qid: store.selectedQuestionId,
    first: list.length ? list[0].seq : 0,
    last: list.length ? list[list.length - 1].seq : 0,
    count: list.length,
  };
});

let streamPrev: { qid: string | null; first: number; last: number; count: number } | null = null;

watch(streamSignature, async (next) => {
  const prev = streamPrev;
  const switched = !prev || prev.qid !== next.qid;
  if (switched) {
    stickToBottom.value = true;
    hasUnreadBelow.value = false;
    streamPrev = next;
    await nextTick();
    if (next.count > 0) scrollStreamToBottom();
    return;
  }
  // 首次加载完成：定位到最新一条
  if (prev.count === 0 && next.count > 0) {
    streamPrev = next;
    await nextTick();
    scrollStreamToBottom();
    return;
  }
  // 加载更早历史（向上翻页）：保持当前阅读位置，禁止跳回顶部
  const prepended = next.first < prev.first && next.last === prev.last;
  if (prepended) {
    const el = streamRef.value;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    streamPrev = next;
    await nextTick();
    if (streamRef.value) {
      streamRef.value.scrollTop = prevTop + (streamRef.value.scrollHeight - prevHeight);
      stickToBottom.value = isNearStreamBottom(streamRef.value);
    }
    return;
  }
  // 追加新消息（发送 / SSE / 增量拉取）：在底部则自动跟随，翻阅历史时只提示不跳动
  const appended = next.last > prev.last || next.count > prev.count;
  streamPrev = next;
  if (!appended) return;
  await nextTick();
  if (next.qid !== store.selectedQuestionId) return;
  if (stickToBottom.value) scrollStreamToBottom();
  else hasUnreadBelow.value = true;
}, { flush: 'pre' });

const STATUS_LABEL: Record<string, string> = {
  draft: '未分配', assigned: '进行中', validating: '校验中',
  needs_clarification: '需澄清',
  completed: '已完成', expired: '已超时', cancelled: '已取消',
};
const ACTIVE = ['assigned', 'validating', 'needs_clarification'];
const DONE = ['completed', 'expired', 'cancelled'];

const filters: Array<{ key: StatusFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'completed', label: '已完成' },
  { key: 'ended', label: '已结束' },
];

const centerGroups: Array<{ key: CenterGroup; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'unassigned', label: '未分配' },
  { key: 'active', label: '进行中' },
  { key: 'completed', label: '已完成' },
  { key: 'ended', label: '已结束' },
];
let centerSearchTimer: ReturnType<typeof setTimeout> | null = null;
// 「待我处理」面板：折叠状态与阶段文案
const showTodo = ref(true);
const todoStageLabel: Record<string, string> = {
  to_lease: '待领取', to_reply: '待回复', to_complete: '待完成', to_review: '待查看',
};
function openTodoItem(item: TodoItem) {
  store.selectQuestion(item.question_id);
}
/** #路由监听解绑函数（onUnmounted 清理） */
let unbindHash: (() => void) | null = null;
const q = computed(() => store.selectedQuestion);
const assignee = computed(() =>
  store.principals.find((p) => p.id === q.value?.assigneeId) ?? null,
);
const hasAgentScope = (p: { scopes?: string[] } | null | undefined) =>
  !!p?.scopes?.includes('agent:execute');
const isAgentTask = computed(() => hasAgentScope(assignee.value));
const isActive = computed(() => !!q.value && !q.value.endedAt && ACTIVE.includes(q.value.status));
const isEnded = computed(() => !!q.value?.endedAt);
const isTaskAdmin = computed(() => store.myScopes.includes('questions:admin'));
const isPublisher = computed(() => !!q.value && !!store.myPrincipalId && q.value.createdBy === store.myPrincipalId);
// 处理人：任务的分配对象本人，或该分配对象为当前账号名下的 Agent
const isAssignee = computed(() => {
  if (!q.value || !store.myPrincipalId) return false;
  if (q.value.assigneeId === store.myPrincipalId) return true;
  const a = store.principals.find((p) => p.id === q.value?.assigneeId);
  return !!a && a.ownerId === store.myPrincipalId;
});
// 分配者（处理人）可把进行中的任务标记为已完成
const canComplete = computed(() =>
  !!q.value && !q.value.endedAt
  && ['assigned', 'needs_clarification'].includes(q.value.status)
  && (isAssignee.value || isTaskAdmin.value));
// 发布者（创建人）可把任务改为已结束 / 重开
const canEndOrReopen = computed(() => !!q.value && (isPublisher.value || isTaskAdmin.value));
const canReopen = computed(() => !!q.value?.endedAt && canEndOrReopen.value);
// 发布者（或管理员）对已完成且未结束的任务可「重新提问」
const canReaskCompleted = computed(() =>
  !!q.value && !q.value.endedAt && q.value.status === 'completed'
  && (isPublisher.value || isTaskAdmin.value));
// 未分配的 draft 任务可以首次分配，已分配的可改派
const canReassign = computed(() =>
  !!q.value && !q.value.endedAt && ['draft', 'assigned', 'needs_clarification'].includes(q.value.status),
);
const centerOrderLabel = computed(() => {
  if (store.centerSort === 'priority') return store.centerOrder === 'desc' ? '高 → 低' : '低 → 高';
  return store.centerOrder === 'desc' ? '新的在前' : '旧的在前';
});

function sortMark(field: CenterSort) {
  if (store.centerSort !== field) return '';
  return store.centerOrder === 'desc' ? ' ↓' : ' ↑';
}

function onCenterSortChange(e: Event) {
  store.setCenterSort((e.target as HTMLSelectElement).value as CenterSort);
}

function onCenterSearchInput(e: Event) {
  const value = (e.target as HTMLInputElement).value;
  if (centerSearchTimer) clearTimeout(centerSearchTimer);
  centerSearchTimer = setTimeout(() => store.setCenterSearch(value), 250);
}

function statusClass(status: string) {
  if (status === 'completed') return 'ok';
  if (['needs_clarification', 'expired'].includes(status)) return 'warn';
  return '';
}

// 列表与标题栏统一用合并状态：已完成 / 已结束
function displayStatus(item: { status: string; endedAt?: string | null }) {
  if (item.endedAt) return { label: '已结束', cls: 'ok' };
  return { label: STATUS_LABEL[item.status] || item.status, cls: statusClass(item.status) };
}

function shortId(id?: string | null) {
  return id ? id.slice(0, 8) : '';
}

function formatTime(iso?: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 HH:mm / MM-DD */
function relativeTime(iso?: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  const ms = d.getTime();
  if (Number.isNaN(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (ms >= yesterday.getTime()) {
    return `昨天 ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  }
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

/** 左侧列表滚动到底部附近时渐进追加下一批（无限滚动） */
function onListScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) store.loadMoreList();
}

/** 任务中心表格滚动到底部附近时按 cursor 追加下一页（无限滚动） */
function onCenterScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) store.loadMoreCenter();
}

/** 是否真正「已结束」：仅看 ended_at（与流程 status 正交），激活态不再误判为结束 */
function isEndedItem(item: { status: string; endedAt?: string | null }) {
  return !!item.endedAt;
}

/** 统一状态符号：已完成绿色 ✓ / 已结束灰色 ■ / 进行中蓝色 ▶ / 异常橙色 ! / 未分配灰色空心圆 ○
 *  已结束（endedAt）与已完成（status=completed 且未结束）必须用不同符号与配色，避免混淆 */
function statusIcon(item: { status: string; endedAt?: string | null }) {
  const label = displayStatus(item).label;
  if (isEndedItem(item)) return { glyph: '■', cls: 'ended', label };
  if (item.status === 'completed') return { glyph: '✓', cls: 'done', label };
  if (item.status === 'draft') return { glyph: '○', cls: 'draft', label };
  if (item.status === 'cancelled') return { glyph: '✕', cls: 'ended', label };
  if (['needs_clarification', 'expired'].includes(item.status)) return { glyph: '!', cls: 'warn', label };
  return { glyph: '▶', cls: 'active', label };
}

const listSortLabel = computed(() =>
  store.listSort === 'created' ? '最新创建' : store.listSort === 'priority' ? '优先级' : '最近更新',
);

function cycleListSort() {
  const next = store.listSort === 'updated' ? 'created' : store.listSort === 'created' ? 'priority' : 'updated';
  store.setListSort(next);
}

function buildPayload(): Record<string, unknown> | null {
  let extra: Record<string, unknown> = {};
  if (extraPayloadText.value.trim()) {
    try {
      const parsed = JSON.parse(extraPayloadText.value);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      extra = parsed as Record<string, unknown>;
    } catch {
      store.error = '附加 JSON 必须是合法的 JSON 对象';
      return null;
    }
  }
  const structured: Record<string, unknown> = {};
  if (description.value.trim()) structured.description = description.value.trim();
  return { ...extra, ...structured };
}

function resetCreateForm() {
  form.title = '';
  description.value = '';
  extraPayloadText.value = '';
  showAdvanced.value = false;
  form.priority = 0;
  form.dueAt = '';
}

async function submitCreate() {
  if (!form.title.trim()) {
    store.error = '请填写任务标题';
    return;
  }
  const payload = buildPayload();
  if (!payload) return;
  const id = await store.createQuestion({
    title: form.title.trim(),
    // auto = 自动路由（省略）；none = 不分配（null）；其余为指定主体
    assigneeId: form.assignee === 'auto' ? undefined : form.assignee === 'none' ? null : form.assignee,
    priority: Number(form.priority) || 0,
    dueAt: form.dueAt || undefined,
    payload,
  });
  if (id) {
    store.showCreate = false;
    resetCreateForm();
  }
}

async function removeTask(item: { id: string; snapshot?: { title?: string } }) {
  const title = item.snapshot?.title || item.id.slice(0, 8);
  if (!window.confirm(`确定删除任务「${title}」？删除后将不再显示在任务列表中。`)) return;
  await store.deleteQuestion(item.id);
}

async function completeTask(id: string) {
  await store.completeQuestion(id);
}

async function endTask(id: string) {
  await store.endQuestion(id);
}

async function reopenTask(id: string) {
  await store.reopen(id);
}

function openReask() {
  store.error = '';
  reaskForm.text = '';
  reaskForm.assigneeId = '';
  showReask.value = true;
}

async function submitReask() {
  if (!q.value || !reaskForm.text.trim()) return;
  const res = await store.reask(q.value.id, reaskForm.text.trim(), reaskForm.assigneeId || undefined);
  if (res) showReask.value = false;
}

function assigneeName(id?: string | null, fallback?: string | null) {
  if (!id) return fallback || '未分配';
  return store.principals.find((p) => p.id === id)?.name ?? fallback ?? '未指定';
}

async function submitMessage() {
  if (!q.value || !messageText.value.trim()) return;
  // 自己发消息后总是滚动到最新
  stickToBottom.value = true;
  const ok = await store.sendMessage(q.value.id, messageText.value);
  if (!ok) return;
  messageText.value = '';
  // Agent 回复由真实轮询的 workbuddy-agent（值守脚本/Worker）领取后提交
}

// Enter 发送，Shift+Enter 换行；中文输入法组合期间不触发发送
function onMessageKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submitMessage();
  }
}

async function removeMessage(m: { id: string }) {
  if (!q.value) return;
  await store.deleteMessage(q.value.id, m.id);
}

function openReassign() {
  reassignForm.assigneeId = 'auto';
  reassignForm.reason = '';
  store.showReassign = true;
}

async function submitReassign() {
  if (!q.value) return;
  const ok = await store.reassign(
    q.value.id,
    reassignForm.assigneeId === 'auto' ? undefined : reassignForm.assigneeId,
    reassignForm.reason,
  );
  if (ok) store.showReassign = false;
}

function openCreate() {
  store.error = '';
  resetCreateForm();
  store.showCreate = true;
}

/** 新建任务表单是否已有内容（用于避免误触 Esc 丢失已输入内容） */
function hasCreateDraft() {
  return !!form.title.trim() || !!description.value.trim() || !!extraPayloadText.value.trim()
    || Number(form.priority) !== 0 || !!form.dueAt;
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (store.showReassign) store.showReassign = false;
    // 新建任务表单已有内容时不响应 Esc，防止误触丢失；仅 × / 取消 关闭
    if (store.showCreate && !hasCreateDraft()) store.showCreate = false;
    if (store.showAccount) store.showAccount = false;
    if (showCreateAccount.value) showCreateAccount.value = false;
    if (showResetPassword.value) showResetPassword.value = false;
    if (showPermissions.value) showPermissions.value = false;
    if (showPermissions.value) showPermissions.value = false;
    if (showReask.value) showReask.value = false;
  }
}

onMounted(() => {
  store.init();
  unbindHash = store.bindHashRouting();
  window.addEventListener('keydown', onKeydown);
});
onUnmounted(() => {
  unbindHash?.();
  window.removeEventListener('keydown', onKeydown);
  if (centerSearchTimer) clearTimeout(centerSearchTimer);
  if (accountSearchTimer) clearTimeout(accountSearchTimer);
});
</script>

<template>
  <div v-if="store.authStatus !== 'ready'" class="auth-page">
    <div class="auth-card">
      <div class="brand auth-brand">问题中心 <span>帐号系统</span></div>
      <div v-if="store.authStatus === 'checking'" class="empty center">正在检查登录状态…</div>
      <template v-else>
        <div class="auth-tabs">
          <button class="auth-tab" :class="{ active: store.authMode === 'login' }"
            @click="store.authMode = 'login'; store.authError = ''">登录</button>
          <button class="auth-tab" :class="{ active: store.authMode === 'register' }"
            @click="store.authMode = 'register'; store.authError = ''">注册</button>
        </div>
        <form class="create-form" @submit.prevent="submitAuth">
          <label>
            <span>用户名（3-32 位字母、数字、下划线、点或短横线）</span>
            <input v-model.trim="authForm.username" class="text-input" autocomplete="username"
              maxlength="32" placeholder="例如：alice" required />
          </label>
          <label v-if="store.authMode === 'register'">
            <span>显示名（选填，默认同用户名）</span>
            <input v-model="authForm.displayName" class="text-input" maxlength="40"
              placeholder="例如：爱丽丝" />
          </label>
          <label>
            <span>密码（至少 6 位）</span>
            <input v-model="authForm.password" class="text-input" type="password"
              :autocomplete="store.authMode === 'login' ? 'current-password' : 'new-password'"
              maxlength="72" placeholder="至少 6 位" required />
          </label>
          <p v-if="store.authError" class="error">{{ store.authError }}</p>
          <button class="btn primary full" :disabled="store.authBusy" type="submit">
            {{ store.authBusy ? '请稍候…' : (store.authMode === 'login' ? '登录' : '注册并进入') }}
          </button>
        </form>
        <p v-if="store.authMode === 'login'" class="hint auth-hint">
          演示账号：demo / demo1234（memory 模式内置，可查看历史数据）
          <button type="button" class="link-btn" @click="fillDemo">填入演示账号</button>
        </p>
        <p class="hint auth-hint">每个账号拥有独立工作区（任务、消息、Agent 互不可见）；登录后可在「账号」里创建自己的 Agent 并获取 API Key。</p>
      </template>
    </div>
  </div>

  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">问题中心 <span>v0.2 MVP</span></div>
      <div class="conn">SSE: <b :class="store.connection">{{ store.connection }}</b> · seq {{ store.lastSeq }}</div>

      <div class="nav-tabs">
        <button class="nav-tab" :class="{ active: store.activeView === 'workbench' }"
          @click="store.switchView('workbench')">工作台</button>
        <button class="nav-tab" :class="{ active: store.activeView === 'center' }"
          @click="store.switchView('center')">任务中心</button>
        <button v-if="store.isAdmin" class="nav-tab" :class="{ active: store.activeView === 'accounts' }"
          @click="store.switchView('accounts')">帐号中心</button>
      </div>

      <button class="btn primary full" @click="openCreate">+ 新建任务</button>

      <div class="panel todo-panel">
        <div class="panel-head">
          <h4 class="todo-toggle" role="button" tabindex="0" :title="showTodo ? '收起待办' : '展开待办'"
            @click="showTodo = !showTodo" @keydown.enter="showTodo = !showTodo">
            <span class="todo-caret">{{ showTodo ? '▾' : '▸' }}</span>待我处理
            <span class="count todo-count" :class="{ attention: store.todo.counts.total > 0 }">{{ store.todo.counts.total }}</span>
          </h4>
          <button class="sort-btn" :disabled="store.todoLoading" title="刷新待办"
            @click="store.loadTodo()">{{ store.todoLoading ? '…' : '↻' }}</button>
        </div>
        <div v-if="showTodo" class="todo-body">
          <div v-if="!store.todo.counts.total" class="meta todo-empty">暂无待办</div>
          <template v-else>
            <div v-for="g in store.todo.groups" :key="g.key" class="todo-group">
              <template v-if="g.items.length">
                <div class="todo-group-head">
                  <span>{{ g.label }}</span>
                  <span class="count">{{ g.count }}</span>
                  <span v-if="g.has_more" class="meta">显示前 {{ g.items.length }} 条</span>
                </div>
                <button v-for="it in g.items" :key="it.question_id" type="button"
                  class="todo-item" :class="{ active: store.selectedQuestionId === it.question_id }"
                  :title="it.title + ' · ' + (todoStageLabel[it.stage] || it.stage)"
                  @click="openTodoItem(it)">
                  <span class="todo-title">{{ it.title }}</span>
                  <span class="todo-tags">
                    <span class="todo-stage" :class="'stage-' + it.stage">{{ todoStageLabel[it.stage] || it.stage }}</span>
                    <span v-if="it.relation === 'both'" class="todo-rel" title="你既是发布者也是处理人">双角色</span>
                  </span>
                </button>
              </template>
            </div>
          </template>
        </div>
      </div>

      <div class="panel task-panel">
        <div class="panel-head">
          <h4>任务列表 <span class="count">{{ store.questionList.length }}<template v-if="store.questionList.length !== store.questionTotal"> / {{ store.questionTotal }}</template></span></h4>
          <button class="sort-btn" :title="'当前排序：' + listSortLabel + '（点击切换）'"
            @click="cycleListSort">{{ listSortLabel }} ⇅</button>
        </div>
        <div class="search-box">
          <input v-model="store.searchText" class="text-input" type="search"
            placeholder="搜索标题 / 发布者 / 处理人…"
            @keydown.enter="store.questionList[0] && store.selectQuestion(store.questionList[0].id)" />
          <button v-if="store.searchText" class="icon-btn" aria-label="清空搜索"
            @click="store.searchText = ''">×</button>
        </div>
        <div class="filters">
          <button v-for="f in filters" :key="f.key" class="chip"
            :class="{ active: store.statusFilter === f.key }"
            @click="store.setStatusFilter(f.key)">{{ f.label }}</button>
        </div>
        <div class="task-list" @scroll="onListScroll">
          <div v-if="!store.questionList.length" class="empty task-empty">
            <template v-if="store.listLoading">加载中…</template>
            <template v-else>
              {{ (store.searchText || store.statusFilter !== 'all') ? '没有匹配的任务' : '暂无任务' }}
              <button v-if="store.searchText || store.statusFilter !== 'all'"
                class="link-btn" @click="store.searchText = ''; store.setStatusFilter('all')">清空筛选</button>
            </template>
          </div>
          <div v-for="item in store.visibleQuestionList" :key="item.id" class="task-item"
            :class="{ active: store.selectedQuestionId === item.id }"
            :title="item.snapshot?.title || '未命名问题'"
            @click="store.selectQuestion(item.id)">
            <div class="task-row task-main">
              <span class="status-icon" :class="statusIcon(item).cls"
                :title="statusIcon(item).label" :aria-label="statusIcon(item).label">{{ statusIcon(item).glyph }}</span>
              <span class="task-title">{{ item.snapshot?.title || '未命名问题' }}</span>
              <span class="task-priority" :class="{ high: (item.priority ?? 0) >= 20 }"
                :title="'优先级 P' + (item.priority ?? 0)">P{{ item.priority ?? 0 }}</span>
              <button class="del-btn" title="删除任务" aria-label="删除任务"
                :disabled="store.busy" @click.stop="removeTask(item)">×</button>
            </div>
            <div class="task-row meta task-sub">
              <span v-if="!item.assigneeId" class="tag-unassigned">未分配</span>
              <span class="task-creator" :title="'发布者：' + (item.createdByName || '未知')">发布 {{ item.createdByName || '—' }}</span>
              <span class="task-assignee" :title="'处理人：' + assigneeName(item.assigneeId)">{{ assigneeName(item.assigneeId) }}</span>
              <span class="task-time" :title="item.dueAt ? '截止 ' + formatTime(item.dueAt) : '更新于 ' + relativeTime(item.updatedAt)">
                {{ relativeTime(item.updatedAt) }}<template v-if="item.dueAt"> · 截止</template>
              </span>
            </div>
          </div>
          <div v-if="store.hasMoreList" class="list-more">
            <button class="btn" :disabled="store.listLoadingMore" @click="store.loadMoreList">
              {{ store.listLoadingMore ? '加载中…' : '加载更多（' + store.visibleQuestionList.length + ' / ' + store.questionTotal + '）' }}
            </button>
          </div>
          <div v-else-if="store.questionList.length" class="list-end">已显示全部 {{ store.questionTotal }} 条</div>
        </div>
      </div>

      <p v-if="store.error && !store.showCreate && !store.showReassign && !store.showAccount && !showReask" class="error">{{ store.error }}</p>

      <div class="account-bar">
        <div class="account-info">
          <span class="account-avatar">{{ (store.account?.displayName || '?').slice(0, 1).toUpperCase() }}</span>
          <div class="account-text">
            <div class="account-name">{{ store.account?.displayName }}</div>
            <div class="meta">@{{ store.account?.username }}</div>
          </div>
        </div>
        <div class="account-actions">
          <button class="btn" title="帐号设置与我的 Agent" @click="openAccountModal">账号</button>
          <button class="btn" title="退出登录" @click="store.logout()">退出</button>
        </div>
      </div>
    </aside>

    <main v-if="store.activeView === 'workbench'" class="chat">
      <template v-if="q">
        <header class="chat-head">
          <div class="head-main">
            <strong>{{ q.snapshot?.title || '未命名问题' }}</strong>
            <span class="badge" :class="displayStatus(q).cls">{{ displayStatus(q).label }}</span>
          </div>
          <div class="meta head-meta">
            {{ q.id }} · v{{ q.version }} · 发布者 {{ q.createdByName || '—' }} · 处理人 {{ assigneeName(q.assigneeId, q.assigneeName) }} · 优先级 {{ q.priority ?? 0 }}
            <span v-if="q.dueAt"> · 截止 {{ formatTime(q.dueAt) }}</span>
            <span v-if="q.completedAt"> · 完成于 {{ formatTime(q.completedAt) }}</span>
          </div>
          <div class="head-actions">
            <button v-if="canComplete" class="btn primary" :disabled="store.busy" title="处理人可将进行中的任务标记为已完成"
              @click="completeTask(q.id)">完成</button>
            <button v-if="canReaskCompleted" class="btn primary" :disabled="store.busy" title="发布者重新提问：任务原地回到进行中，执行者可再次处理"
              @click="openReask">重新提问</button>
            <button v-if="!q.endedAt && canEndOrReopen" class="btn" :disabled="store.busy" title="发布者可将任务改为已结束"
              @click="endTask(q.id)">结束</button>
            <button v-if="canReopen" class="btn primary" :disabled="store.busy" title="发布者可重开已结束的任务"
              @click="reopenTask(q.id)">重开</button>
          </div>
        </header>

        <div ref="streamRef" class="stream" @scroll="onStreamScroll">
          <div v-if="store.hasOlderMessages" class="load-older">
            <button class="btn" :disabled="store.loadingOlder" @click="store.loadOlderMessages()">
              {{ store.loadingOlder ? '加载中…' : '加载更早消息' }}
            </button>
          </div>
          <div v-if="!store.selectedMessages.length" class="empty center">
            {{ store.messagesLoading ? '消息加载中…' : '该任务暂无消息' }}
          </div>
          <div v-for="m in store.selectedMessages" :key="m.eventId" class="msg-item">
            <QuestionCard v-if="m.cardType === 'question_card'" :message="m" />
            <ClarifyCard v-else-if="m.cardType === 'clarify_card'" :message="m" />
            <div v-else-if="m.cardType === 'reply_bubble'" class="bubble"
              :class="m.role === 'human' ? 'me' : 'other'">
              <span class="bubble-author meta">{{ m.content.authorName || m.content.actorName || m.role }}</span>
              <MarkdownText :text="m.content.summary || ''" />
            </div>
            <div v-else class="notice"><MarkdownText :text="m.content.text || m.content.eventType || ''" /></div>
            <button class="msg-del" title="删除这条消息" aria-label="删除这条消息"
              :disabled="store.busy" @click="removeMessage(m)">×</button>
          </div>
        </div>
        <button v-if="hasUnreadBelow" class="stream-jump" type="button" title="滚动到最新消息"
          @click="scrollStreamToBottom(true)">有新消息 ↓</button>

        <footer class="composer">
          <template v-if="!isEnded">
            <div class="form">
              <div class="row">
                <textarea v-model="messageText" class="text-input grow message-input" rows="2"
                  placeholder="发消息 / 回复（支持 Markdown：**粗体**、`代码`、- 列表、链接等；Enter 发送，Shift+Enter 换行）"
                  @keydown="onMessageKeydown"></textarea>
                <button class="btn primary" :disabled="store.busy || !messageText.trim()" @click="submitMessage">发送</button>
                <button v-if="canReassign" class="btn" :disabled="store.busy" @click="openReassign">
                  {{ q.status === 'draft' ? '分配' : '重新分配' }}
                </button>
                <button v-if="q.supersededBy" class="btn"
                  @click="store.selectQuestion(q.supersededBy)">查看新任务</button>
              </div>
              <p class="hint">
                <template v-if="q.status === 'completed' && !q.endedAt">
                  任务已完成，发布者可「重新提问」让任务回到进行中；仍可继续发消息补充说明
                </template>
                <template v-else>
                  聊天随时可用，只有点右上角「结束」才会关闭聊天<template v-if="isActive">；{{ isAgentTask ? `${assignee?.name || 'Agent'} 收到后会领取执行并回复` : '可随时切换到任务中心查看全部任务' }}</template>
                </template>
              </p>
            </div>
          </template>
          <div v-else class="done-bar">
            <span class="meta">该任务已结束，聊天已关闭；点击右上角「重开」可继续</span>
          </div>
        </footer>
      </template>
      <div v-else class="empty center">在左侧「新建任务」创建，或从任务列表选择一个任务查看其独立聊天流</div>
    </main>

    <main v-else-if="store.activeView === 'center'" class="chat task-center">
      <header class="center-head">
        <div class="head-main">
          <strong class="center-title">任务中心</strong>
          <span class="meta">已加载 {{ store.centerItems.length }} / 共 {{ store.centerTotal }} 个任务</span>
        </div>
        <button class="btn primary" @click="openCreate">+ 新建任务</button>
      </header>
      <div class="center-toolbar">
        <div class="search-box center-search">
          <input :value="store.centerSearch" class="text-input" type="search"
            placeholder="搜索标题 / 发布者 / 处理人 / 附加字段…"
            @input="onCenterSearchInput" />
        </div>
        <div class="filters">
          <button v-for="g in centerGroups" :key="g.key" class="chip"
            :class="{ active: store.centerGroup === g.key }"
            @click="store.setCenterGroup(g.key)">{{ g.label }}</button>
        </div>
        <div class="center-sort">
          <span class="meta">排序</span>
          <select class="text-input" :value="store.centerSort" @change="onCenterSortChange">
            <option value="created_at">创建时间</option>
            <option value="updated_at">更新时间</option>
            <option value="priority">优先级</option>
          </select>
          <button class="btn" title="切换升序 / 降序" @click="store.toggleCenterOrder()">{{ centerOrderLabel }}</button>
        </div>
      </div>
      <div v-if="store.centerLoading && !store.centerItems.length" class="empty center">任务加载中…</div>
      <div v-else-if="!store.centerItems.length" class="empty center">暂无符合条件的任务</div>
      <div v-else class="center-table-wrap" @scroll="onCenterScroll">
        <table class="center-table">
          <thead>
            <tr>
              <th>标题</th>
              <th>发布者</th>
              <th>状态</th>
              <th>处理人</th>
              <th>优先级</th>
              <th class="sortable" @click="store.setCenterSort('created_at')">创建时间{{ sortMark('created_at') }}</th>
              <th class="sortable" @click="store.setCenterSort('updated_at')">更新时间{{ sortMark('updated_at') }}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in store.centerItems" :key="item.id" @click="store.selectQuestion(item.id)">
              <td class="center-title-cell">
                {{ item.snapshot?.title || '未命名问题' }}
                <div class="meta">{{ shortId(item.id) }}</div>
              </td>
              <td>{{ item.createdByName || '—' }}</td>
              <td>
                <span class="center-status">
                  <span class="status-icon" :class="statusIcon(item).cls"
                    :title="statusIcon(item).label">{{ statusIcon(item).glyph }}</span>
                  {{ statusIcon(item).label }}
                </span>
              </td>
              <td>{{ assigneeName(item.assigneeId) }}</td>
              <td>P{{ item.priority ?? 0 }}</td>
              <td class="meta">{{ formatTime(item.createdAt) }}</td>
              <td class="meta">{{ formatTime(item.updatedAt) }}</td>
              <td><button class="btn" @click.stop="store.selectQuestion(item.id)">打开</button></td>
            </tr>
          </tbody>
        </table>
        <div v-if="store.centerHasMore" class="list-more center-more">
          <button class="btn" :disabled="store.centerLoadingMore || store.centerLoading" @click="store.loadMoreCenter">
            {{ store.centerLoadingMore ? '加载中…' : '加载更多（' + store.centerItems.length + ' / ' + store.centerTotal + '）' }}
          </button>
        </div>
        <div v-else-if="store.centerItems.length" class="list-end center-end">已显示全部 {{ store.centerTotal }} 条</div>
      </div>
    </main>

    <main v-else class="chat account-center">
      <header class="center-head">
        <div class="head-main">
          <strong class="center-title">帐号中心</strong>
          <span class="meta">共 {{ store.accountsTotal }} 个帐号</span>
        </div>
        <button class="btn primary" @click="openCreateAccount">+ 新建帐号</button>
      </header>
      <div class="center-toolbar">
        <div class="search-box center-search">
          <input class="text-input" type="search" placeholder="搜索用户名 / 显示名…"
            @input="onAccountSearchInput" />
        </div>
        <div class="filters">
          <button v-for="f in accountFilters" :key="f.key" class="chip"
            :class="{ active: store.accountsStatusFilter === f.key }"
            @click="store.setAccountsStatus(f.key)">{{ f.label }}</button>
        </div>
      </div>
      <p v-if="accountCenterMessage" class="account-ok account-center-msg">{{ accountCenterMessage }}</p>
      <p v-if="store.error" class="error account-center-msg">{{ store.error }}</p>
      <div v-if="store.accountsLoading && !store.accountsItems.length" class="empty center">帐号加载中…</div>
      <div v-else-if="!store.accountsItems.length" class="empty center">暂无符合条件的帐号</div>
      <div v-else class="center-table-wrap">
        <table class="center-table account-table">
          <thead>
            <tr>
              <th>用户名</th>
              <th>显示名</th>
              <th>权限</th>
              <th>状态</th>
              <th>Agent</th>
              <th>创建时间</th>
              <th>最近登录</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in store.accountsItems" :key="a.id">
              <td>
                <strong>{{ a.username }}</strong>
                <span v-if="a.username === store.account?.username" class="badge account-self">当前</span>
              </td>
              <td>{{ a.displayName }}</td>
              <td>
                <span class="badge" :class="{ ok: a.scopes?.includes('accounts:manage') }">
                  {{ a.scopes?.includes('accounts:manage') ? '管理员' : '普通成员' }}
                </span>
                <span class="meta account-scope-count">{{ a.scopes?.length || 0 }} 项权限</span>
              </td>
              <td>
                <span class="badge" :class="{ ok: a.status === 'active', warn: a.status !== 'active' }">
                  {{ a.status === 'active' ? '启用' : '停用' }}
                </span>
              </td>
              <td>{{ a.agentCount }}</td>
              <td class="meta">{{ formatTime(a.createdAt) }}</td>
              <td class="meta">{{ a.lastLoginAt ? formatTime(a.lastLoginAt) : '从未登录' }}</td>
              <td>
                <div class="account-row-actions">
                  <button class="btn" :disabled="store.accountsBusy"
                    @click="openPermissions(a)">权限</button>
                  <button class="btn" :disabled="store.accountsBusy || a.username === store.account?.username"
                    @click="openResetPassword(a)">重置密码</button>
                  <button v-if="a.status === 'active'" class="btn"
                    :disabled="store.accountsBusy || a.username === store.account?.username"
                    @click="toggleAccountStatus(a)">停用</button>
                  <button v-else class="btn" :disabled="store.accountsBusy"
                    @click="toggleAccountStatus(a)">启用</button>
                  <button class="btn danger" :disabled="store.accountsBusy || a.username === store.account?.username"
                    @click="deleteAccount(a)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="hint account-center-msg">删除账号立即失效且不可恢复（历史任务与消息保留）；仅需临时禁用请用「停用」。API Key 无法查看，仅在创建或轮换时显示一次。</p>
    </main>

    <!-- 新建任务弹窗：点击遮罩不关闭，避免误触丢失已输入内容（仅 × / 取消 / Esc 关闭） -->
    <div v-if="store.showCreate" class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="create-title">
        <div class="modal-head">
          <strong id="create-title">新建任务</strong>
          <button class="icon-btn" aria-label="关闭" @click="store.showCreate = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitCreate">
          <label>
            <span>处理人</span>
            <select v-model="form.assignee">
              <option value="auto">自动路由（按能力匹配执行者）</option>
              <option value="none">不分配（未分配，稍后再指派）</option>
              <option v-for="p in store.principals" :key="p.id" :value="p.id">
                {{ hasAgentScope(p) ? '可执行' : '仅查看' }} · {{ p.name }}
              </option>
            </select>
          </label>
          <div class="row">
            <label class="grow">
              <span>优先级</span>
              <input v-model.number="form.priority" type="number" min="0" max="100" />
            </label>
            <label class="grow">
              <span>截止时间</span>
              <input v-model="form.dueAt" type="datetime-local" />
            </label>
          </div>
          <label>
            <span>任务标题（必填）</span>
            <input v-model="form.title" class="text-input" maxlength="200" required
              placeholder="例如：有全局任务中心吗？能否按权限查询并过滤所有任务？" />
          </label>
          <div class="field-group">
            <label>
              <span>任务说明 / 背景（选填）</span>
              <textarea v-model="description" class="plain" rows="3"
                placeholder="用自然语言描述要解决的问题或希望 Agent 关注的重点，例如：有全局任务中心吗？能否按权限查询并过滤所有任务？"></textarea>
            </label>
            <button class="link-btn" type="button" @click="showAdvanced = !showAdvanced">
              {{ showAdvanced ? '收起附加 JSON' : '高级：附加 JSON 字段（可选）' }}
            </button>
            <label v-if="showAdvanced">
              <span>附加 JSON（与任务说明合并，同名字段以任务说明为准）</span>
              <textarea v-model="extraPayloadText" rows="3" placeholder='{"source":"web-demo"}'></textarea>
            </label>
          </div>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="store.showCreate = false">取消</button>
            <button class="btn primary" :disabled="store.busy" type="submit">创建并下发</button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="store.showReassign" class="modal-backdrop" @click.self="store.showReassign = false">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reassign-title">
        <div class="modal-head">
          <strong id="reassign-title">{{ q?.status === 'draft' ? '分配任务' : '重新分配任务' }}</strong>
          <button class="icon-btn" aria-label="关闭" @click="store.showReassign = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitReassign">
          <label>
            <span>新处理人</span>
            <select v-model="reassignForm.assigneeId">
              <option value="auto">自动路由（按能力匹配执行者）</option>
              <option v-for="p in store.principals" :key="p.id" :value="p.id">
                {{ hasAgentScope(p) ? '可执行' : '仅查看' }} · {{ p.name }}
              </option>
            </select>
          </label>
          <label>
            <span>改派原因（选填）</span>
            <input v-model="reassignForm.reason" class="text-input" maxlength="300" placeholder="例如：原处理人负载过高" />
          </label>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="store.showReassign = false">取消</button>
            <button class="btn primary" :disabled="store.busy" type="submit">{{ q?.status === 'draft' ? '确认分配' : '确认改派' }}</button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="showReask" class="modal-backdrop" @click.self="showReask = false">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reask-title">
        <div class="modal-head">
          <strong id="reask-title">重新提问</strong>
          <button class="icon-btn" aria-label="关闭" @click="showReask = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitReask">
          <p class="hint">任务会原地回到「进行中」，执行者可重新领取并处理；原对话记录保留。</p>
          <label>
            <span>补充问题 / 修改要求</span>
            <textarea v-model="reaskForm.text" class="text-input" rows="4" maxlength="4000"
              placeholder="说明还需要补充或修改什么（支持 Markdown）" required></textarea>
          </label>
          <label>
            <span>重新分配给（选填，默认仍由当前处理人处理）</span>
            <select v-model="reaskForm.assigneeId">
              <option value="">保持当前处理人</option>
              <option v-for="p in store.principals" :key="p.id" :value="p.id" :disabled="!hasAgentScope(p)">
                {{ hasAgentScope(p) ? '可执行' : '仅查看（不可领取）' }} · {{ p.name }}
              </option>
            </select>
          </label>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="showReask = false">取消</button>
            <button class="btn primary" :disabled="store.busy || !reaskForm.text.trim()" type="submit">重新提问</button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="store.showAccount" class="modal-backdrop" @click.self="store.showAccount = false">
      <div class="modal account-modal" role="dialog" aria-modal="true" aria-labelledby="account-title">
        <div class="modal-head">
          <strong id="account-title">帐号设置</strong>
          <button class="icon-btn" aria-label="关闭" @click="store.showAccount = false">×</button>
        </div>
        <p v-if="store.error" class="error">{{ store.error }}</p>
        <p v-if="accountMessage" class="account-ok">{{ accountMessage }}</p>

        <section class="account-section">
          <h4>基本资料</h4>
          <div class="create-form">
            <label>
              <span>用户名</span>
              <input class="text-input" :value="store.account?.username" disabled />
            </label>
            <label>
              <span>显示名（消息作者名、任务处理人显示）</span>
              <div class="row">
                <input v-model="accountForm.displayName" class="text-input grow" maxlength="40" />
                <button class="btn primary" :disabled="store.accountBusy" @click="saveDisplayName">保存</button>
              </div>
            </label>
          </div>
        </section>

        <section class="account-section">
          <h4>修改密码</h4>
          <div class="create-form">
            <div class="row">
              <label class="grow">
                <span>当前密码</span>
                <input v-model="accountForm.currentPassword" class="text-input" type="password"
                  autocomplete="current-password" maxlength="72" />
              </label>
              <label class="grow">
                <span>新密码（至少 6 位）</span>
                <input v-model="accountForm.newPassword" class="text-input" type="password"
                  autocomplete="new-password" maxlength="72" />
              </label>
            </div>
            <div class="row">
              <button class="btn" :disabled="store.accountBusy || !accountForm.currentPassword || !accountForm.newPassword"
                @click="savePassword">修改密码</button>
              <span class="hint">修改后其他设备上的登录会立即失效</span>
            </div>
          </div>
        </section>

        <section class="account-section">
          <h4>我的 API Key（与登录用户同一身份）</h4>
          <p class="hint">当前登录身份自带 agent:execute 权限：既可用登录令牌直接调用 /api/agent/*，也可签发下面的 API Key 供值守脚本使用。API Key 明文仅在生成/轮换时显示一次，之后无法查看或找回，请立即保存。</p>
          <div class="row">
            <span class="badge" :class="{ ok: store.hasApiKey, warn: !store.hasApiKey }">
              {{ store.hasApiKey ? '已签发' : '未签发' }}
            </span>
            <button class="btn primary" :disabled="store.accountBusy" @click="store.issueOwnApiKey()">
              {{ store.hasApiKey ? '轮换我的 Key' : '生成我的 Key' }}
            </button>
            <button v-if="store.hasApiKey" class="btn" :disabled="store.accountBusy"
              @click="store.revokeOwnApiKey()">吊销</button>
          </div>
          <div v-if="store.newOwnKey" class="apikey-box">
            <div class="apikey-title">我的 API Key（仅显示这一次，请立即保存）</div>
            <code class="apikey-value">{{ store.newOwnKey }}</code>
            <button class="btn" @click="copyAgentKey(store.newOwnKey)">复制</button>
          </div>
        </section>

        <section class="account-section">
          <h4>我的 Agent（{{ store.agents.length }}）</h4>
          <p class="hint">也可以创建独立的纯执行 Agent（只具备执行权限），用其 API Key 调用 /api/agent/* 领取并处理任务。</p>
          <p v-if="store.accountMessage" class="account-ok">{{ store.accountMessage }}</p>
          <div v-if="!store.agents.length" class="empty">还没有 Agent</div>
          <div v-for="a in store.agents" :key="a.id" class="agent-row">
            <div class="agent-main">
              <strong>{{ a.name }}</strong>
              <span class="badge" :class="{ ok: a.status === 'active', warn: a.status !== 'active' }">
                {{ a.status === 'active' ? '启用' : '停用' }}
              </span>
              <span class="meta">{{ shortId(a.id) }}</span>
            </div>
            <div class="row">
              <button class="btn" :disabled="store.accountBusy" @click="store.rotateAgentKey(a.id)">轮换 Key</button>
              <button v-if="a.status === 'active'" class="btn" :disabled="store.accountBusy"
                @click="store.updateAgent(a.id, { status: 'disabled' })">停用</button>
              <button v-else class="btn" :disabled="store.accountBusy"
                @click="store.updateAgent(a.id, { status: 'active' })">启用</button>
              <button class="btn danger" :disabled="store.accountBusy"
                @click="store.deleteAgent(a.id, a.name)">删除</button>
            </div>
          </div>
          <div class="row agent-create">
            <input v-model="accountForm.newAgentName" class="text-input grow" maxlength="50"
              placeholder="新 Agent 名称，例如：my-worker" @keyup.enter="submitCreateAgent" />
            <button class="btn primary" :disabled="store.accountBusy" @click="submitCreateAgent">创建 Agent</button>
          </div>
          <div v-if="store.newAgentKey" class="apikey-box">
            <div class="apikey-title">新 API Key（仅显示这一次，请立即保存）</div>
            <code class="apikey-value">{{ store.newAgentKey }}</code>
            <button class="btn" @click="copyAgentKey()">复制</button>
          </div>
        </section>
      </div>
    </div>

    <div v-if="showCreateAccount" class="modal-backdrop" @click.self="showCreateAccount = false">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="create-account-title">
        <div class="modal-head">
          <strong id="create-account-title">新建帐号</strong>
          <button class="icon-btn" aria-label="关闭" @click="showCreateAccount = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitCreateAccount">
          <label>
            <span>用户名（3-32 位字母、数字、下划线、点或短横线）</span>
            <input v-model.trim="createAccountForm.username" class="text-input" maxlength="32"
              autocomplete="off" placeholder="例如：alice" required />
          </label>
          <label>
            <span>显示名（选填，默认同用户名）</span>
            <input v-model="createAccountForm.displayName" class="text-input" maxlength="40"
              placeholder="例如：爱丽丝" />
          </label>
          <label>
            <span>初始密码（至少 6 位）</span>
            <input v-model="createAccountForm.password" class="text-input" type="password"
              autocomplete="new-password" maxlength="72" placeholder="至少 6 位" required />
          </label>
          <p class="hint">新帐号拥有独立工作区，可自行登录、修改密码、创建 Agent。</p>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="showCreateAccount = false">取消</button>
            <button class="btn primary" :disabled="store.accountsBusy" type="submit">创建帐号</button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="showPermissions" class="modal-backdrop" @click.self="showPermissions = false">
      <div class="modal permission-modal" role="dialog" aria-modal="true" aria-labelledby="permissions-title">
        <div class="modal-head">
          <strong id="permissions-title">权限管理 · {{ permissionForm.username }}</strong>
          <button class="icon-btn" aria-label="关闭" @click="showPermissions = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitPermissions">
          <p class="hint">勾选该账号可使用的功能权限，保存后立即生效；权限变更不会影响其登录状态。</p>
          <div v-for="g in permissionGroups" :key="g.key" class="perm-group">
            <div class="perm-group-title">{{ g.label }}</div>
            <label v-for="p in permissionsOfGroup(g.key)" :key="p.key" class="perm-item">
              <input type="checkbox" :checked="permissionForm.scopes.includes(p.key)"
                :disabled="isSelfPermissionTarget && p.key === 'accounts:manage'"
                @change="togglePermissionScope(p.key, ($event.target as HTMLInputElement).checked)" />
              <span class="perm-text">
                <strong>{{ p.label }}</strong>
                <span class="meta">{{ p.description }}</span>
              </span>
            </label>
          </div>
          <p v-if="isSelfPermissionTarget" class="hint">不能移除当前登录账号自己的「帐号管理」权限，避免无法再进入帐号中心。</p>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="showPermissions = false">取消</button>
            <button class="btn primary" :disabled="store.accountsBusy" type="submit">保存权限</button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="showResetPassword" class="modal-backdrop" @click.self="showResetPassword = false">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reset-password-title">
        <div class="modal-head">
          <strong id="reset-password-title">重置密码 · {{ resetPasswordForm.username }}</strong>
          <button class="icon-btn" aria-label="关闭" @click="showResetPassword = false">×</button>
        </div>
        <form class="create-form" @submit.prevent="submitResetPassword">
          <label>
            <span>新密码（至少 6 位）</span>
            <input v-model="resetPasswordForm.password" class="text-input" type="password"
              autocomplete="new-password" maxlength="72" placeholder="至少 6 位" required />
          </label>
          <p class="hint">重置后该帐号的旧密码与所有登录会话立即失效，请将新密码告知帐号持有人。</p>
          <p v-if="store.error" class="error">{{ store.error }}</p>
          <div class="modal-foot">
            <button class="btn" type="button" @click="showResetPassword = false">取消</button>
            <button class="btn primary" :disabled="store.accountsBusy" type="submit">确认重置</button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
