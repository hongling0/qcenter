import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api, getToken, setToken, setUnauthorizedHandler } from '../api/client';
import { buildHash, parseHash, resolveRoute, type AppView } from '../route';

export interface AccountView {
  id: string;
  username: string;
  displayName: string;
  status: string;
  createdAt?: string;
  lastLoginAt?: string | null;
}

export interface AgentView {
  id: string;
  name: string;
  status: string;
  ownerId: string | null;
  callbackUrl: string | null;
  scopes: string[];
}

export interface AccountAdminItem {
  id: string;
  username: string;
  displayName: string;
  status: string;
  createdAt: string;
  lastLoginAt: string | null;
  agentCount: number;
  scopes: string[];
}

export interface PermissionDef {
  key: string;
  label: string;
  description: string;
  group: 'account' | 'task' | 'agent';
}

export interface Message {
  id: string;
  seq: number;
  eventId: string;
  questionId: string | null;
  cardType: 'question_card' | 'clarify_card' | 'conclusion_card' | 'system_notice' | 'reply_bubble';
  role: string;
  content: Record<string, any>;
  createdAt: string;
}

export interface QuestionView {
  id: string;
  status: string;
  version: number;
  snapshot: { title: string; type: string; options?: any; rules?: any };
  payload: Record<string, unknown>;
  priority: number;
  dueAt: string | null;
  createdBy: string;
  createdByName?: string | null;
  assigneeId?: string | null;
  assigneeName?: string | null;
  supersededBy?: string | null;
  endedAt?: string | null;
  /** 结束原因：manual_end（发布者/管理员手动结束）或 cancelled（取消） */
  closeReason?: string | null;
  completedAt?: string | null;
  completedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskListItem {
  id: string;
  status: string;
  version: number;
  snapshot: { title: string; type?: string } & Record<string, any>;
  priority: number;
  dueAt: string | null;
  createdBy: string;
  createdByName?: string | null;
  assigneeId: string | null;
  assigneeName?: string | null;
  endedAt: string | null;
  closeReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type StatusFilter = 'all' | 'active' | 'completed' | 'ended';
export type CenterGroup = 'all' | 'unassigned' | 'active' | 'completed' | 'ended';
export type CenterSort = 'created_at' | 'updated_at' | 'priority';

export type TodoStage = 'to_lease' | 'to_reply' | 'to_complete' | 'to_review';
export type TodoGroupKey = 'executor' | 'publisher';
export type TodoRelation = 'executor' | 'publisher' | 'both';

export interface TodoItem {
  question_id: string;
  title: string;
  status: string;
  version: number;
  priority: number;
  group: TodoGroupKey;
  stage: TodoStage;
  relation: TodoRelation;
  allowed_actions: string[];
  assignee_id: string | null;
  assignee_name: string | null;
  created_by: string;
  created_by_name: string | null;
  completed_at: string | null;
  completed_by: string | null;
  completed_by_name: string | null;
  lease_expires_at: string | null;
  last_message_seq: number | null;
  message_count: number;
  updated_at: string;
  created_at: string;
}

export interface TodoGroup {
  key: TodoGroupKey;
  label: string;
  count: number;
  has_more: boolean;
  items: TodoItem[];
}

export interface TodoCounts {
  executor: number;
  publisher: number;
  total: number;
  by_stage: Record<TodoStage, number>;
}

export interface TodoState {
  counts: TodoCounts;
  groups: TodoGroup[];
}

const emptyTodoCounts = (): TodoCounts => ({
  executor: 0, publisher: 0, total: 0,
  by_stage: { to_lease: 0, to_reply: 0, to_complete: 0, to_review: 0 },
});

const SSE_EVENT_TYPES = [
  'question.created', 'question.assigned', 'question.reopened', 'question.reactivated', 'question.reassigned',
  'question.deleted', 'question.ended', 'question.delivered', 'question.opened',
  'question.clarify', 'question.message', 'message.deleted', 'response.submitted',
  'conclusion.generated', 'conclusion.validated', 'question.completed',
  'question.reasked',
  'question.expired', 'question.cancelled',
];

// 消息流会投影到聊天的 SSE 事件（租约/心跳等不产生消息，无需拉取）
const MESSAGE_EVENT_TYPES = new Set([
  'question.created', 'question.assigned', 'question.reopened', 'question.reassigned', 'question.deleted',
  'question.ended', 'question.clarify', 'question.message', 'response.submitted',
  'question.completed', 'question.reasked',
  'question.delivered', 'question.expired', 'question.cancelled',
]);
const MESSAGE_PAGE_SIZE = 30;

export const useChatStore = defineStore('chat', () => {
  const messages = ref<Message[]>([]);
  const questionsById = ref<Record<string, QuestionView>>({});
  const conclusionsById = ref<Record<string, any>>({});
  const principals = ref<Array<{ id: string; name: string; ownerId?: string | null; scopes: string[]; capabilities: any[] }>>([]);
  const connection = ref<'idle' | 'open' | 'closed'>('idle');
  const busy = ref(false);
  const error = ref('');
  // ---- 帐号与会话 ----
  const authStatus = ref<'checking' | 'guest' | 'ready'>('checking');
  const authMode = ref<'login' | 'register'>('login');
  const authBusy = ref(false);
  const authError = ref('');
  const account = ref<AccountView | null>(null);
  const showAccount = ref(false);
  const accountBusy = ref(false);
  const accountMessage = ref('');
  const agents = ref<AgentView[]>([]);
  /** 新建 / 轮换 Agent 后仅展示一次的明文 API Key */
  const newAgentKey = ref('');
  /** 当前登录主体自身的 API Key 状态与一次性明文 */
  const hasApiKey = ref(false);
  const newOwnKey = ref('');
  /** 当前登录主体的权限范围（决定是否显示帐号中心） */
  const myScopes = ref<string[]>([]);
  /** 当前登录主体的 principal id（用于判断是否为任务发布者/处理人） */
  const myPrincipalId = ref('');
  // ---- 帐号中心（管理员管理账号） ----
  const accountsItems = ref<AccountAdminItem[]>([]);
  const accountsTotal = ref(0);
  const accountsLoading = ref(false);
  const accountsBusy = ref(false);
  const accountsSearch = ref('');
  const accountsStatusFilter = ref<'all' | 'active' | 'disabled'>('all');
  /** 可分配权限清单（随账号列表接口下发） */
  const permissionCatalog = ref<PermissionDef[]>([]);
  let accountsToken = 0;
  let accountsReloadTimer: ReturnType<typeof setTimeout> | null = null;
  const lastSeq = ref(0);
  const selectedQuestionId = ref<string | null>(null);
  const statusFilter = ref<StatusFilter>('all');
  const searchText = ref('');
  /** 左侧问题列表排序：最近更新 / 最新创建 / 优先级 */
  const listSort = ref<'updated' | 'created' | 'priority'>('updated');
  /** 左侧列表渐进加载：首屏只取一页，滚动到底部再按服务端 cursor 追加，避免大容量数据一次性传输/渲染 */
  const listPageSize = 20;
  const listItems = ref<TaskListItem[]>([]);
  const listTotal = ref(0);
  const listHasMore = ref(false);
  const listNextCursor = ref<string | null>(null);
  const listLoading = ref(false);
  const listLoadingMore = ref(false);
  let listToken = 0;
  let listRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let listReloadTimer: ReturnType<typeof setTimeout> | null = null;
  const showCreate = ref(false);
  const showReassign = ref(false);
  // 页面视图：工作台（侧栏任务列表 + 聊天）/ 任务中心 / 帐号中心
  const activeView = ref<AppView>('workbench');
  /** 会话就绪后才会把视图同步到地址栏，避免覆盖刷新时带进来的 #路由 */
  let routeReady = false;
  let hashUnbind: (() => void) | null = null;
  const centerItems = ref<QuestionView[]>([]);
  const centerTotal = ref(0);
  const centerLimit = 20;
  const centerGroup = ref<CenterGroup>('all');
  const centerSort = ref<CenterSort>('created_at');
  const centerOrder = ref<'asc' | 'desc'>('desc');
  const centerSearch = ref('');
  const centerLoading = ref(false);
  const centerLoadingMore = ref(false);
  const centerHasMore = ref(false);
  const centerNextCursor = ref<string | null>(null);
  let centerToken = 0;
  let centerRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  // 消息流分页状态：只保留当前选中任务已加载的窗口，历史/更新均按 seq 游标 + limit 拉取
  const messagesLoading = ref(false);
  const loadingOlder = ref(false);
  const hasOlderMessages = ref(false);
  const oldestSeq = ref<number | null>(null);
  const newestSeq = ref<number | null>(null);
  // 统一待办「待我处理」：执行者（待领取/待回复/待完成）与发布者（待查看）
  const todo = ref<TodoState>({ counts: emptyTodoCounts(), groups: [] });
  const todoLoading = ref(false);
  let todoToken = 0;
  let todoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let messagesToken = 0;
  let source: EventSource | null = null;
  let sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let sseRetryDelay = 1000;

  const key = () => crypto.randomUUID();

  const isAdmin = computed(() => myScopes.value.includes('accounts:manage'));

  const questionTotal = computed(() => listTotal.value);

  /** 左侧列表即服务端返回的当前已加载页（按服务端排序/过滤/搜索） */
  const questionList = computed(() => listItems.value);
  const visibleQuestionList = computed(() => listItems.value);
  const hasMoreList = computed(() => listHasMore.value);

  watch([searchText, statusFilter, listSort], () => {
    if (listReloadTimer) clearTimeout(listReloadTimer);
    listReloadTimer = setTimeout(() => {
      listReloadTimer = null;
      void loadMyTasks();
    }, 220);
  });

  function buildListParams(limit: number, cursor?: string | null): string {
    const params = new URLSearchParams();
    params.set('sort', listSort.value);
    params.set('filter', statusFilter.value);
    params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const kw = searchText.value.trim();
    if (kw) params.set('q', kw);
    return params.toString();
  }

  /** 统一待办「待我处理」：执行者 / 发布者两个分组，按任务当前动作归组（同一任务只出现一次） */
  async function loadTodo() {
    const token = ++todoToken;
    todoLoading.value = true;
    try {
      const res = await api<any>('/api/me/todo?limit=50');
      if (token !== todoToken) return;
      todo.value = {
        counts: { ...emptyTodoCounts(), ...(res.counts || {}) },
        groups: Array.isArray(res.groups) ? res.groups : [],
      };
    } catch {
      // 待办是辅助信息，加载失败不打断主流程（保持上一次结果）
    } finally {
      if (token === todoToken) todoLoading.value = false;
    }
  }

  /**
   * 拉取左侧列表第一页（默认 20 条）。
   * keepLoaded=true 时按当前已加载数量刷新（SSE 增量刷新用，最多刷新已滚出来的部分，不重拉全量）。
   */
  async function loadMyTasks(opts: { keepLoaded?: boolean } = {}) {
    const token = ++listToken;
    listLoading.value = true;
    try {
      const limit = opts.keepLoaded ? Math.max(listItems.value.length, listPageSize) : listPageSize;
      const res = await api<any>(`/api/me/tasks?${buildListParams(limit)}`);
      if (token !== listToken) return;
      listItems.value = (res.items || []) as TaskListItem[];
      listTotal.value = Number(res.total || 0);
      listHasMore.value = Boolean(res.has_more);
      listNextCursor.value = res.next_cursor ?? null;
      if (typeof res.last_seq === 'number') lastSeq.value = Math.max(lastSeq.value, res.last_seq);
      void loadTodo();
      // 首次进入、当前选中任务不存在、或切换筛选/搜索后选中任务已不在结果中时，
      // 默认选中列表第一条并按需加载详情/消息（keepLoaded 刷新保持当前选中，即使它在后面的分页里）
      const selectedInList = listItems.value.some((x) => x.id === selectedQuestionId.value);
      const needSelectFirst = !selectedQuestionId.value
        || !questionsById.value[selectedQuestionId.value]
        || (!opts.keepLoaded && !selectedInList);
      if (needSelectFirst) {
        const first = listItems.value[0];
        if (first) {
          selectedQuestionId.value = first.id;
          void loadQuestionDetail(first.id);
          void loadInitialMessages(first.id);
        } else {
          selectedQuestionId.value = null;
          clearMessages();
        }
      }
    } catch (e: any) {
      if (token === listToken) error.value = e.message || '加载任务列表失败';
    } finally {
      if (token === listToken) listLoading.value = false;
    }
  }

  /** 滚动到底部：按服务端 cursor 拉取下一页并追加 */
  async function loadMoreList() {
    if (listLoading.value || listLoadingMore.value || !listHasMore.value) return;
    const cursor = listNextCursor.value;
    if (!cursor) return;
    const token = listToken;
    listLoadingMore.value = true;
    try {
      const res = await api<any>(`/api/me/tasks?${buildListParams(listPageSize, cursor)}`);
      if (token !== listToken) return;
      const seen = new Set(listItems.value.map((x) => x.id));
      const next = ((res.items || []) as TaskListItem[]).filter((x) => !seen.has(x.id));
      listItems.value = [...listItems.value, ...next];
      listTotal.value = Number(res.total ?? listTotal.value);
      listHasMore.value = Boolean(res.has_more);
      listNextCursor.value = res.next_cursor ?? null;
    } catch (e: any) {
      error.value = e.message || '加载更多失败';
    } finally {
      listLoadingMore.value = false;
    }
  }

  /** SSE 事件去抖：按已加载数量刷新列表 + 当前选中任务详情（不再全量拉取收件箱） */
  function scheduleListRefresh() {
    if (listRefreshTimer) return;
    listRefreshTimer = setTimeout(() => {
      listRefreshTimer = null;
      void loadMyTasks({ keepLoaded: true });
      if (selectedQuestionId.value) void loadQuestionDetail(selectedQuestionId.value);
    }, 180);
  }

  /** 按需加载单个任务详情（含结论），仅在选中任务 / SSE 刷新当前任务时调用 */
  async function loadQuestionDetail(id: string) {
    try {
      const detail = await api<any>(`/api/questions/${id}`);
      const question = detail?.question;
      if (!question) return;
      // 兜底：若详情未带 assigneeId，从 assignment 补齐（同 source of truth）
      if (question.assigneeId === undefined && detail?.assignment) {
        question.assigneeId = detail.assignment.principalId ?? null;
      }
      questionsById.value = { ...questionsById.value, [question.id]: question };
      const nextConclusions = { ...conclusionsById.value };
      if (detail?.conclusion) nextConclusions[id] = detail.conclusion;
      else delete nextConclusions[id];
      conclusionsById.value = nextConclusions;
    } catch (e: any) {
      // 任务已被删除：清掉选中态，刷新列表后自动选中下一条
      if (e?.status === 404 && selectedQuestionId.value === id) {
        const nextQuestions = { ...questionsById.value };
        delete nextQuestions[id];
        questionsById.value = nextQuestions;
        selectedQuestionId.value = null;
        clearMessages();
        void loadMyTasks();
      }
    }
  }

  const selectedQuestion = computed(() =>
    selectedQuestionId.value
      ? questionsById.value[selectedQuestionId.value]
        ?? (listItems.value.find((x) => x.id === selectedQuestionId.value) as unknown as QuestionView | undefined)
        ?? null
      : null,
  );

  const selectedMessages = computed(() =>
    messages.value.filter((m) => m.questionId === selectedQuestionId.value),
  );

  const selectedConclusion = computed(() =>
    selectedQuestionId.value ? conclusionsById.value[selectedQuestionId.value] ?? null : null,
  );

  function selectQuestion(id: string) {
    activeView.value = 'workbench';
    selectedQuestionId.value = id;
    error.value = '';
    void loadQuestionDetail(id);
    void loadInitialMessages(id);
  }

  function clearMessages() {
    messagesToken++;
    messages.value = [];
    hasOlderMessages.value = false;
    oldestSeq.value = null;
    newestSeq.value = null;
    loadingOlder.value = false;
    messagesLoading.value = false;
  }

  /** 首次进入任务：拉取最新一页消息（默认最近 30 条） */
  async function loadInitialMessages(questionId: string) {
    const token = ++messagesToken;
    messagesLoading.value = true;
    loadingOlder.value = false;
    try {
      const page = await api<any>(
        `/api/questions/${questionId}/messages?limit=${MESSAGE_PAGE_SIZE}`,
      );
      if (token !== messagesToken || selectedQuestionId.value !== questionId) return;
      messages.value = (page.items || []) as Message[];
      hasOlderMessages.value = Boolean(page.has_more);
      oldestSeq.value = page.next_before_seq ?? null;
      newestSeq.value = page.next_after_seq ?? null;
    } catch (e: any) {
      if (token === messagesToken) error.value = e.message || '加载消息失败';
    } finally {
      if (token === messagesToken) messagesLoading.value = false;
    }
  }

  /** 向上翻历史：before_seq = 已加载最老消息的 seq，每次拉 limit 条 */
  async function loadOlderMessages() {
    const questionId = selectedQuestionId.value;
    if (!questionId || loadingOlder.value || !hasOlderMessages.value) return;
    const before = oldestSeq.value;
    if (before === null) { hasOlderMessages.value = false; return; }
    const token = messagesToken;
    loadingOlder.value = true;
    try {
      const page = await api<any>(
        `/api/questions/${questionId}/messages?before_seq=${before}&limit=${MESSAGE_PAGE_SIZE}`,
      );
      if (token !== messagesToken || selectedQuestionId.value !== questionId) return;
      if (page.items?.length) {
        messages.value = mergeMessages(page.items);
        oldestSeq.value = page.next_before_seq ?? oldestSeq.value;
      }
      hasOlderMessages.value = Boolean(page.has_more);
    } catch (e: any) {
      if (token === messagesToken) error.value = e.message || '加载更早消息失败';
    } finally {
      if (token === messagesToken) loadingOlder.value = false;
    }
  }

  /** 向后增量拉取：after_seq = 已加载最新消息的 seq，循环翻页直到追平（单次最多 5 页） */
  async function loadNewMessages(questionId: string) {
    if (selectedQuestionId.value !== questionId) return;
    const token = messagesToken;
    let cursor = newestSeq.value ?? 0;
    for (let step = 0; step < 5; step++) {
      let page: any;
      try {
        page = await api<any>(
          `/api/questions/${questionId}/messages?after_seq=${cursor}&limit=100`,
        );
      } catch (e: any) {
        if (token === messagesToken) error.value = e.message || '加载新消息失败';
        return;
      }
      if (token !== messagesToken || selectedQuestionId.value !== questionId) return;
      if (page.items?.length) {
        messages.value = mergeMessages(page.items);
        if (oldestSeq.value === null) oldestSeq.value = page.items[0].seq;
      }
      const next = page.next_after_seq ?? cursor;
      if (next !== null && next !== undefined) {
        newestSeq.value = newestSeq.value === null ? next : Math.max(newestSeq.value, next);
      }
      if (!page.has_more || next === cursor) break;
      cursor = next;
    }
  }

  function setStatusFilter(f: StatusFilter) {
    statusFilter.value = f;
  }

  function setListSort(s: 'updated' | 'created' | 'priority') {
    listSort.value = s;
  }

  function buildCenterParams(limit: number, cursor?: string | null): string {
    const params = new URLSearchParams();
    params.set('group', centerGroup.value);
    params.set('sort', centerSort.value);
    params.set('order', centerOrder.value);
    params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    if (centerSearch.value.trim()) params.set('q', centerSearch.value.trim());
    return params.toString();
  }

  /**
   * 加载任务中心第一页（服务端过滤 / 排序 / 游标分页，默认 20 条）。
   * keepLoaded=true 时按已加载数量刷新（SSE 增量刷新用，不清空已滚出来的行）。
   */
  async function loadTaskCenter(opts: { keepLoaded?: boolean } = {}) {
    const token = ++centerToken;
    centerLoading.value = true;
    try {
      const limit = opts.keepLoaded ? Math.max(centerItems.value.length, centerLimit) : centerLimit;
      const res = await api<any>(`/api/questions?${buildCenterParams(limit)}`);
      if (token !== centerToken) return;
      centerItems.value = (res.items || []) as QuestionView[];
      centerTotal.value = Number(res.total || 0);
      centerHasMore.value = Boolean(res.has_more);
      centerNextCursor.value = res.next_cursor ?? null;
    } catch (e: any) {
      if (token === centerToken) error.value = e.message || '加载任务中心失败';
    } finally {
      if (token === centerToken) centerLoading.value = false;
    }
  }

  /** 任务中心无限滚动：按服务端 cursor 追加下一页 */
  async function loadMoreCenter() {
    if (centerLoading.value || centerLoadingMore.value || !centerHasMore.value) return;
    const cursor = centerNextCursor.value;
    if (!cursor) return;
    const token = centerToken;
    centerLoadingMore.value = true;
    try {
      const res = await api<any>(`/api/questions?${buildCenterParams(centerLimit, cursor)}`);
      if (token !== centerToken) return;
      const seen = new Set(centerItems.value.map((x) => x.id));
      const next = ((res.items || []) as QuestionView[]).filter((x) => !seen.has(x.id));
      centerItems.value = [...centerItems.value, ...next];
      centerTotal.value = Number(res.total ?? centerTotal.value);
      centerHasMore.value = Boolean(res.has_more);
      centerNextCursor.value = res.next_cursor ?? null;
    } catch (e: any) {
      error.value = e.message || '加载更多任务失败';
    } finally {
      centerLoadingMore.value = false;
    }
  }

  /** SSE 事件去抖：仅按已加载数量刷新任务中心当前行，避免全量重载与滚动跳动 */
  function scheduleCenterRefresh() {
    if (centerRefreshTimer) return;
    centerRefreshTimer = setTimeout(() => {
      centerRefreshTimer = null;
      if (activeView.value === 'center') void loadTaskCenter({ keepLoaded: true });
    }, 180);
  }

  // ---------- # 路由与视图同步 ----------

  /** 把当前视图写回地址栏；push=true 新增历史记录，否则原地替换 */
  function writeHash(options: { push?: boolean } = {}) {
    if (!routeReady || typeof window === 'undefined' || authStatus.value !== 'ready') return;
    const target = buildHash(
      activeView.value,
      activeView.value === 'workbench' ? selectedQuestionId.value : null,
    );
    if (window.location.hash === target) return;
    const state = { view: activeView.value };
    if (options.push) window.history.pushState(state, '', target);
    else window.history.replaceState(state, '', target);
  }

  /** 把地址栏 hash 应用为当前视图（刷新直达 / 前进后退 / 手改地址都走这里） */
  function applyHashRoute() {
    if (typeof window === 'undefined' || authStatus.value !== 'ready') return;
    const route = resolveRoute(parseHash(window.location.hash), isAdmin.value);
    if (route.view !== activeView.value) {
      activeView.value = route.view;
      if (route.view === 'center') void loadTaskCenter();
      if (route.view === 'accounts') void loadAccounts();
    }
    if (route.view === 'workbench' && route.questionId && route.questionId !== selectedQuestionId.value) {
      selectQuestion(route.questionId);
    }
    // 非法 / 无权限路由（如普通成员访问 #/accounts）规范化为实际生效的地址
    const canonical = buildHash(
      route.view,
      route.view === 'workbench' ? (route.questionId ?? selectedQuestionId.value) : null,
    );
    if (window.location.hash !== canonical) {
      window.history.replaceState({ view: route.view }, '', canonical);
    }
  }

  /** 监听 hashchange / popstate，返回解绑函数 */
  function bindHashRouting(): () => void {
    if (typeof window === 'undefined') return () => {};
    if (hashUnbind) return hashUnbind;
    const onHashChange = () => applyHashRoute();
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('popstate', onHashChange);
    hashUnbind = () => {
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('popstate', onHashChange);
      hashUnbind = null;
    };
    return hashUnbind;
  }

  /** 视图 / 选中任务变化后原地同步地址栏（切换页签用 push 另推一条，这里只做替换兜底） */
  watch([activeView, selectedQuestionId], () => {
    writeHash();
  });

  function switchView(view: AppView) {
    if (view === 'accounts' && !isAdmin.value) return;
    activeView.value = view;
    writeHash({ push: true });
    if (view === 'center') void loadTaskCenter();
    if (view === 'accounts') void loadAccounts();
  }

  // ---------- 帐号中心 ----------

  async function loadAccounts() {
    const token = ++accountsToken;
    accountsLoading.value = true;
    try {
      const params = new URLSearchParams();
      if (accountsSearch.value.trim()) params.set('q', accountsSearch.value.trim());
      if (accountsStatusFilter.value !== 'all') params.set('status', accountsStatusFilter.value);
      const qs = params.toString();
      const res = await api<any>(`/api/accounts${qs ? `?${qs}` : ''}`);
      if (token !== accountsToken) return;
      accountsItems.value = (res.items || []) as AccountAdminItem[];
      accountsTotal.value = Number(res.total ?? accountsItems.value.length);
      if (Array.isArray(res.permissions)) permissionCatalog.value = res.permissions as PermissionDef[];
    } catch (e: any) {
      if (token === accountsToken) error.value = e.message || '加载帐号失败';
    } finally {
      if (token === accountsToken) accountsLoading.value = false;
    }
  }

  function setAccountsStatus(status: 'all' | 'active' | 'disabled') {
    accountsStatusFilter.value = status;
    void loadAccounts();
  }

  function setAccountsSearch(text: string) {
    accountsSearch.value = text;
    if (accountsReloadTimer) clearTimeout(accountsReloadTimer);
    accountsReloadTimer = setTimeout(() => {
      accountsReloadTimer = null;
      void loadAccounts();
    }, 220);
  }

  async function createAccount(input: { username: string; displayName?: string; password: string }): Promise<boolean> {
    accountsBusy.value = true;
    error.value = '';
    try {
      await api('/api/accounts', {
        method: 'POST',
        body: {
          username: input.username.trim(),
          password: input.password,
          display_name: input.displayName?.trim() || undefined,
        },
      });
      await loadAccounts();
      return true;
    } catch (e: any) {
      error.value = e.message || '创建账号失败';
      return false;
    } finally {
      accountsBusy.value = false;
    }
  }

  async function updateAccount(
    accountId: string,
    patch: { displayName?: string; status?: 'active' | 'disabled' },
  ): Promise<boolean> {
    accountsBusy.value = true;
    error.value = '';
    try {
      const body: Record<string, unknown> = {};
      if (patch.displayName !== undefined) body.display_name = patch.displayName.trim();
      if (patch.status !== undefined) body.status = patch.status;
      const target = accountsItems.value.find((a) => a.id === accountId);
      await api(`/api/accounts/${accountId}`, { method: 'PATCH', body });
      await loadAccounts();
      // 修改的是当前账号资料时同步本地显示
      if (patch.displayName && target?.username === account.value?.username) {
        if (account.value) account.value = { ...account.value, displayName: patch.displayName.trim() };
        await loadPrincipals();
      }
      return true;
    } catch (e: any) {
      error.value = e.message || '更新账号失败';
      return false;
    } finally {
      accountsBusy.value = false;
    }
  }

  async function resetAccountPassword(accountId: string, newPassword: string): Promise<boolean> {
    accountsBusy.value = true;
    error.value = '';
    try {
      await api(`/api/accounts/${accountId}/reset-password`, {
        method: 'POST',
        body: { new_password: newPassword },
      });
      return true;
    } catch (e: any) {
      error.value = e.message || '重置密码失败';
      return false;
    } finally {
      accountsBusy.value = false;
    }
  }

  async function deleteAccount(accountId: string): Promise<boolean> {
    accountsBusy.value = true;
    error.value = '';
    try {
      await api(`/api/accounts/${accountId}`, { method: 'DELETE' });
      await loadAccounts();
      return true;
    } catch (e: any) {
      error.value = e.message || '删除账号失败';
      return false;
    } finally {
      accountsBusy.value = false;
    }
  }

  /** 管理员更新账号权限（完整替换 scope 列表）；若修改的是当前账号，同步本地权限 */
  async function updateAccountPermissions(accountId: string, scopes: string[]): Promise<boolean> {
    accountsBusy.value = true;
    error.value = '';
    try {
      const target = accountsItems.value.find((a) => a.id === accountId);
      const res = await api<any>(`/api/accounts/${accountId}/permissions`, {
        method: 'PUT',
        body: { scopes },
      });
      const updated = res?.account;
      if (target?.username === account.value?.username && Array.isArray(updated?.scopes)) {
        myScopes.value = updated.scopes;
      }
      await loadAccounts();
      return true;
    } catch (e: any) {
      error.value = e.message || '更新权限失败';
      return false;
    } finally {
      accountsBusy.value = false;
    }
  }

  function setCenterGroup(group: CenterGroup) {
    centerGroup.value = group;
    void loadTaskCenter();
  }

  function setCenterSort(sort: CenterSort) {
    centerSort.value = sort;
    centerOrder.value = 'desc';
    void loadTaskCenter();
  }

  function toggleCenterOrder() {
    centerOrder.value = centerOrder.value === 'desc' ? 'asc' : 'desc';
    void loadTaskCenter();
  }

  function setCenterSearch(text: string) {
    centerSearch.value = text;
    void loadTaskCenter();
  }

  function resetWorkspace() {
    closeSSE();
    sseRetryDelay = 1000;
    source = null;
    connection.value = 'idle';
    messages.value = [];
    questionsById.value = {};
    conclusionsById.value = {};
    listItems.value = [];
    listTotal.value = 0;
    listHasMore.value = false;
    listNextCursor.value = null;
    listLoading.value = false;
    listLoadingMore.value = false;
    listToken++;
    if (listRefreshTimer) { clearTimeout(listRefreshTimer); listRefreshTimer = null; }
    if (listReloadTimer) { clearTimeout(listReloadTimer); listReloadTimer = null; }
    todo.value = { counts: emptyTodoCounts(), groups: [] };
    todoLoading.value = false;
    todoToken++;
    if (todoRefreshTimer) { clearTimeout(todoRefreshTimer); todoRefreshTimer = null; }
    centerItems.value = [];
    centerTotal.value = 0;
    centerHasMore.value = false;
    centerNextCursor.value = null;
    centerLoading.value = false;
    centerLoadingMore.value = false;
    centerToken++;
    if (centerRefreshTimer) { clearTimeout(centerRefreshTimer); centerRefreshTimer = null; }
    accountsItems.value = [];
    accountsTotal.value = 0;
    accountsLoading.value = false;
    accountsBusy.value = false;
    accountsSearch.value = '';
    accountsStatusFilter.value = 'all';
    permissionCatalog.value = [];
    accountsToken++;
    if (accountsReloadTimer) { clearTimeout(accountsReloadTimer); accountsReloadTimer = null; }
    myScopes.value = [];
    myPrincipalId.value = '';
    principals.value = [];
    agents.value = [];
    selectedQuestionId.value = null;
    activeView.value = 'workbench';
    routeReady = false;
    lastSeq.value = 0;
    showCreate.value = false;
    showReassign.value = false;
    showAccount.value = false;
    newAgentKey.value = '';
    newOwnKey.value = '';
    hasApiKey.value = false;
    clearMessages();
  }

  /** 会话失效 / 退出登录：回到登录页 */
  function forceGuest(message = '') {
    resetWorkspace();
    account.value = null;
    setToken('');
    authStatus.value = 'guest';
    authError.value = message;
  }

  async function loadMe() {
    const res = await api<any>('/api/auth/me');
    if (res.account) account.value = res.account;
    hasApiKey.value = !!res.hasApiKey;
    if (Array.isArray(res.principal?.scopes)) myScopes.value = res.principal.scopes;
    if (typeof res.principal?.id === 'string') myPrincipalId.value = res.principal.id;
  }

  async function enterWorkspace() {
    authStatus.value = 'ready';
    authError.value = '';
    try {
      await Promise.all([loadMe(), loadPrincipals(), loadMyTasks()]);
      // 会话就绪后按地址栏 #路由 落地视图 / 直达任务，再开启双向同步
      applyHashRoute();
      routeReady = true;
      writeHash();
      connectSSE();
    } catch (e: any) {
      error.value = e.message || '加载工作区失败';
    }
  }

  async function init() {
    setUnauthorizedHandler(() => {
      if (authStatus.value !== 'ready') return;
      forceGuest('登录已过期，请重新登录');
    });
    if (!getToken()) {
      authStatus.value = 'guest';
      return;
    }
    authStatus.value = 'checking';
    try {
      const me = await api<any>('/api/auth/me');
      account.value = me.account;
      await enterWorkspace();
    } catch {
      forceGuest();
    }
  }

  async function login(username: string, password: string): Promise<boolean> {
    authBusy.value = true;
    authError.value = '';
    try {
      setToken('');
      const res = await api<any>('/api/auth/login', {
        method: 'POST', body: { username, password },
      });
      setToken(res.token);
      account.value = res.account;
      await enterWorkspace();
      return true;
    } catch (e: any) {
      authError.value = e.message || '登录失败';
      return false;
    } finally {
      authBusy.value = false;
    }
  }

  async function register(username: string, displayName: string, password: string): Promise<boolean> {
    authBusy.value = true;
    authError.value = '';
    try {
      setToken('');
      const res = await api<any>('/api/auth/register', {
        method: 'POST',
        body: { username, password, display_name: displayName.trim() || undefined },
      });
      setToken(res.token);
      account.value = res.account;
      await enterWorkspace();
      return true;
    } catch (e: any) {
      authError.value = e.message || '注册失败';
      return false;
    } finally {
      authBusy.value = false;
    }
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } catch { /* 令牌可能已失效，忽略并清理本地会话 */ }
    forceGuest();
  }

  async function updateProfile(displayName: string): Promise<boolean> {
    accountBusy.value = true;
    error.value = '';
    try {
      const res = await api<any>('/api/auth/profile', {
        method: 'PATCH', body: { display_name: displayName.trim() },
      });
      if (account.value) account.value = { ...account.value, displayName: res.account.displayName };
      await loadPrincipals();
      return true;
    } catch (e: any) {
      error.value = e.message || '保存失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function changePassword(currentPassword: string, newPassword: string): Promise<boolean> {
    accountBusy.value = true;
    error.value = '';
    try {
      const res = await api<any>('/api/auth/change-password', {
        method: 'POST',
        body: { current_password: currentPassword, new_password: newPassword },
      });
      // 旧令牌已全部失效，换上新令牌保持当前会话
      setToken(res.token);
      return true;
    } catch (e: any) {
      error.value = e.message || '修改密码失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function loadAgents() {
    try {
      agents.value = await api<AgentView[]>('/api/account/agents');
    } catch (e: any) {
      error.value = e.message || '加载 Agent 失败';
    }
  }

  async function openAccount() {
    error.value = '';
    newAgentKey.value = '';
    newOwnKey.value = '';
    showAccount.value = true;
    await Promise.all([loadMe(), loadAgents()]);
  }

  /** 为当前登录主体签发 / 轮换自身 API Key（与登录用户是同一身份） */
  async function issueOwnApiKey(): Promise<boolean> {
    accountBusy.value = true;
    error.value = '';
    try {
      const res = await api<any>('/api/account/api-key', { method: 'POST', body: {} });
      newOwnKey.value = res.apiKey;
      hasApiKey.value = true;
      return true;
    } catch (e: any) {
      error.value = e.message || '生成 API Key 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function revokeOwnApiKey(): Promise<boolean> {
    if (!window.confirm('吊销后使用该 Key 的 Agent 脚本将立即失效，确定继续？')) return false;
    accountBusy.value = true;
    error.value = '';
    try {
      await api('/api/account/api-key', { method: 'DELETE', body: {} });
      hasApiKey.value = false;
      newOwnKey.value = '';
      return true;
    } catch (e: any) {
      error.value = e.message || '吊销 API Key 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function createAgent(name: string): Promise<boolean> {
    accountBusy.value = true;
    error.value = '';
    try {
      const res = await api<any>('/api/account/agents', {
        method: 'POST', body: { name: name.trim() },
      });
      newAgentKey.value = res.apiKey;
      await Promise.all([loadAgents(), loadPrincipals()]);
      return true;
    } catch (e: any) {
      error.value = e.message || '创建 Agent 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function rotateAgentKey(agentId: string): Promise<boolean> {
    if (!window.confirm('轮换后旧 API Key 立即失效，确定继续？')) return false;
    accountBusy.value = true;
    error.value = '';
    try {
      const res = await api<any>(`/api/account/agents/${agentId}/rotate-key`, {
        method: 'POST', body: {},
      });
      newAgentKey.value = res.apiKey;
      await loadAgents();
      return true;
    } catch (e: any) {
      error.value = e.message || '轮换 Key 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function deleteAgent(agentId: string, name = ''): Promise<boolean> {
    if (!window.confirm(`删除 Agent${name ? `「${name}」` : ''}？删除后其 API Key 立即失效，名下未完成的任务会立即释放并重新入队；历史记录保留，操作不可恢复。`)) return false;
    accountBusy.value = true;
    error.value = '';
    try {
      await api<any>(`/api/account/agents/${agentId}`, { method: 'DELETE' });
      newAgentKey.value = '';
      await Promise.all([loadAgents(), loadPrincipals()]);
      accountMessage.value = `Agent${name ? `「${name}」` : ''}已删除`;
      return true;
    } catch (e: any) {
      error.value = e.message || '删除 Agent 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function updateAgent(agentId: string, patch: { name?: string; status?: 'active' | 'disabled' }): Promise<boolean> {
    accountBusy.value = true;
    error.value = '';
    try {
      await api<any>(`/api/account/agents/${agentId}`, { method: 'PATCH', body: patch });
      await Promise.all([loadAgents(), loadPrincipals()]);
      return true;
    } catch (e: any) {
      error.value = e.message || '更新 Agent 失败';
      return false;
    } finally {
      accountBusy.value = false;
    }
  }

  async function loadPrincipals() {
    principals.value = await api<any[]>('/api/principals');
  }

  function mergeMessages(incoming: Message[]): Message[] {
    const map = new Map(messages.value.map((m) => [m.eventId, m]));
    for (const m of incoming) map.set(m.eventId, m);
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }

  function closeSSE() {
    if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
    const current = source;
    source = null;
    if (current) {
      current.onopen = null;
      current.onerror = null;
      current.close();
    }
  }

  function scheduleSSEReconnect(delay: number) {
    if (sseRetryTimer) clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(() => {
      sseRetryTimer = null;
      if (!source && getToken()) connectSSE();
    }, delay);
  }

  function connectSSE() {
    closeSSE();
    if (!getToken()) return;
    const url = `/api/stream?token=${encodeURIComponent(getToken())}&lastEventId=${lastSeq.value}`;
    const es = new EventSource(url);
    source = es;
    es.onopen = () => {
      connection.value = 'open';
      sseRetryDelay = 1000;
    };
    es.onerror = () => {
      connection.value = 'closed';
      if (source !== es) return;
      // EventSource 自带无限立即重连会放大服务端压力：这里主动关闭并做指数退避（1s→2s→…→30s + 抖动）
      closeSSE();
      const delay = Math.min(30000, sseRetryDelay) + Math.floor(Math.random() * 250);
      sseRetryDelay = Math.min(30000, sseRetryDelay * 2);
      scheduleSSEReconnect(delay);
    };
    es.addEventListener('replaced', () => {
      // 同账号连接数超上限被新连接顶替：放慢重连节奏，避免多标签页互相踢
      connection.value = 'closed';
      if (source !== es) return;
      closeSSE();
      scheduleSSEReconnect(10000 + Math.floor(Math.random() * 5000));
    });
    const onEvent = (e: MessageEvent) => {
      const event = JSON.parse(e.data);
      lastSeq.value = Math.max(lastSeq.value, Number(event.seq));
      applyEvent(event);
    };
    // 服务端按 SSE 规范写了 `event: <eventType>`，命名事件不会触发 onmessage，
    // 需要按事件名逐一注册监听，否则界面不会实时刷新。
    es.onmessage = onEvent;
    for (const type of SSE_EVENT_TYPES) es.addEventListener(type, onEvent as EventListener);
  }

  async function applyEvent(event: any) {
    const selectedBefore = selectedQuestionId.value;
    // 列表已改为服务端分页流式加载：SSE 仅去抖增量刷新当前已加载页 + 选中任务详情
    scheduleListRefresh();
    // 任务中心打开时，有新事件就刷新当前页，保证排序与状态最新
    if (activeView.value === 'center') scheduleCenterRefresh();
    if (activeView.value !== 'workbench') return;
    // 选中任务被删除：立即清空选中态，列表刷新后自动选中下一条
    if (event?.eventType === 'question.deleted' && event?.aggregateId === selectedBefore) {
      if (selectedBefore) {
        const nextQuestions = { ...questionsById.value };
        delete nextQuestions[selectedBefore];
        questionsById.value = nextQuestions;
      }
      selectedQuestionId.value = null;
      clearMessages();
      return;
    }
    if (!selectedBefore || selectedQuestionId.value !== selectedBefore) return;
    // 单条消息被删除：直接从当前消息窗口移除，无需重新拉取
    if (event?.eventType === 'message.deleted' && event?.aggregateId === selectedBefore) {
      const mid = event.payload?.messageId;
      if (mid) messages.value = messages.value.filter((m) => m.id !== mid);
      return;
    }
    // 仅当前选中任务产生了消息投影时，才按游标增量拉取新消息
    if (event?.aggregateId === selectedBefore && MESSAGE_EVENT_TYPES.has(event.eventType)) {
      await loadNewMessages(selectedBefore);
    }
  }

  async function createQuestion(params: {
    title: string;
    /** undefined = 自动路由；null = 不分配（未分配） */
    assigneeId?: string | null;
    priority?: number;
    dueAt?: string;
    payload?: Record<string, unknown>;
  }): Promise<string | null> {
    busy.value = true;
    error.value = '';
    try {
      const res = await api<any>('/api/questions', {
        method: 'POST',
        idempotencyKey: key(),
        body: {
          title: params.title,
          // JSON.stringify 会丢弃 undefined（自动路由）、保留 null（未分配）
          assignee_id: params.assigneeId === undefined ? undefined : params.assigneeId,
          priority: params.priority ?? 0,
          due_at: params.dueAt ? new Date(params.dueAt).toISOString() : undefined,
          payload: { ...(params.payload || {}), source: 'web-demo' },
        },
      });
      // api() 已解包 envelope.data，这里直接读 question.id
      const id = res?.question?.id ?? null;
      // 创建已成功，刷新列表失败不应导致弹窗不关闭或误报创建失败
      try {
        await loadMyTasks();
      } catch (e: any) {
        error.value = `任务已创建，但刷新列表失败：${e.message}`;
      }
      if (id) selectQuestion(id);
      return id;
    } catch (e: any) {
      error.value = e.message;
      return null;
    } finally {
      busy.value = false;
    }
  }

  async function deleteQuestion(questionId: string) {
    busy.value = true;
    error.value = '';
    try {
      await api(`/api/questions/${questionId}`, {
        method: 'DELETE',
        idempotencyKey: key(),
      });
      // 删除的是当前选中任务：清掉选中态，刷新后自动选中列表第一条
      if (selectedQuestionId.value === questionId) {
        selectedQuestionId.value = null;
        const nextQuestions = { ...questionsById.value };
        delete nextQuestions[questionId];
        questionsById.value = nextQuestions;
        clearMessages();
      }
      await loadMyTasks();
      return true;
    } catch (e: any) {
      error.value = e.message;
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function sendMessage(questionId: string, text: string): Promise<boolean> {
    const content = text.trim();
    if (!content) return false;
    busy.value = true;
    error.value = '';
    try {
      await api(`/api/questions/${questionId}/messages`, {
        method: 'POST',
        idempotencyKey: key(),
        body: { text: content },
      });
      await loadMyTasks();
      await loadNewMessages(questionId);
      return true;
    } catch (e: any) {
      error.value = e.message;
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function deleteMessage(questionId: string, messageId: string): Promise<boolean> {
    error.value = '';
    try {
      await api(`/api/questions/${questionId}/messages/${messageId}`, {
        method: 'DELETE',
        idempotencyKey: key(),
      });
      messages.value = messages.value.filter((m) => m.id !== messageId);
      return true;
    } catch (e: any) {
      error.value = e.message || '删除消息失败';
      return false;
    }
  }

  async function reassign(questionId: string, assigneeId?: string, reason?: string) {
    busy.value = true;
    error.value = '';
    try {
      await api(`/api/questions/${questionId}/reassign`, {
        method: 'POST', idempotencyKey: key(),
        body: { assignee_id: assigneeId || undefined, reason: reason || undefined },
      });
      await loadMyTasks();
      await loadNewMessages(questionId);
      showReassign.value = false;
      return true;
    } catch (e: any) {
      error.value = e.message;
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 处理人 / 管理员把进行中的任务手动标记为已完成 */
  async function completeQuestion(questionId: string) {
    busy.value = true;
    error.value = '';
    try {
      const res = await api<any>(`/api/questions/${questionId}/complete`, {
        method: 'POST', idempotencyKey: key(), body: {},
      });
      await loadMyTasks();
      await loadQuestionDetail(questionId);
      await loadNewMessages(questionId);
      return res;
    } catch (e: any) {
      error.value = e.message;
      return null;
    } finally {
      busy.value = false;
    }
  }

  /** 发布者重新提问：已完成任务原地回到进行中（追加消息、重置租约，执行者可重新领取） */
  async function reask(questionId: string, text: string, assigneeId?: string) {
    busy.value = true;
    error.value = '';
    try {
      const res = await api<any>(`/api/publisher/tasks/${questionId}/reask`, {
        method: 'POST', idempotencyKey: key(),
        body: { text, ...(assigneeId ? { assignee_id: assigneeId } : {}) },
      });
      await loadMyTasks();
      await loadQuestionDetail(questionId);
      await loadNewMessages(questionId);
      if (activeView.value === 'center') void loadTaskCenter({ keepLoaded: true });
      return res;
    } catch (e: any) {
      error.value = e.message || '重新提问失败';
      return null;
    } finally {
      busy.value = false;
    }
  }

  async function endQuestion(questionId: string) {
    busy.value = true;
    error.value = '';
    try {
      await api(`/api/questions/${questionId}/end`, {
        method: 'POST', idempotencyKey: key(), body: {},
      });
      await loadMyTasks();
      await loadNewMessages(questionId);
      return true;
    } catch (e: any) {
      error.value = e.message;
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function reopen(questionId: string) {
    busy.value = true;
    error.value = '';
    try {
      const res = await api<any>(`/api/questions/${questionId}/reopen`, {
        method: 'POST', idempotencyKey: key(), body: {},
      });
      await loadMyTasks();
      const id = res?.question?.id;
      if (id) selectQuestion(id);
      return id ?? null;
    } catch (e: any) {
      error.value = e.message;
      return null;
    } finally {
      busy.value = false;
    }
  }

  return {
    messages, questionsById, conclusionsById, principals,
    connection, busy, error, lastSeq,
    authStatus, authMode, authBusy, authError, account,
    showAccount, accountBusy, accountMessage, agents, newAgentKey, hasApiKey, newOwnKey,
    myScopes, myPrincipalId, isAdmin, accountsItems, accountsTotal, accountsLoading, accountsBusy,
    accountsSearch, accountsStatusFilter, permissionCatalog, loadAccounts, setAccountsStatus, setAccountsSearch,
    createAccount, updateAccount, deleteAccount, resetAccountPassword, updateAccountPermissions,
    messagesLoading, loadingOlder, hasOlderMessages, oldestSeq, newestSeq,
    selectedQuestionId, statusFilter, searchText, listSort, showCreate, showReassign,
    activeView, centerItems, centerTotal, centerLimit, bindHashRouting, applyHashRoute,
    centerGroup, centerSort, centerOrder, centerSearch, centerLoading,
    centerLoadingMore, centerHasMore, centerNextCursor, loadMoreCenter,
    questionList, questionTotal, visibleQuestionList, hasMoreList, loadMoreList,
    listLoading, listLoadingMore,
    todo, todoLoading, loadTodo,
    selectedQuestion, selectedMessages, selectedConclusion,
    init, login, register, logout, updateProfile, changePassword,
    openAccount, loadMe, loadAgents, createAgent, rotateAgentKey, updateAgent, deleteAgent,
    issueOwnApiKey, revokeOwnApiKey,
    selectQuestion, loadOlderMessages, loadNewMessages,
    setStatusFilter, setListSort, switchView, loadTaskCenter, setCenterGroup, setCenterSort,
    toggleCenterOrder, setCenterSearch,
    createQuestion, deleteQuestion, deleteMessage, sendMessage, reassign, reopen, endQuestion, completeQuestion,
    reask,
  };
});
