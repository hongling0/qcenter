/**
 * 浏览器地址栏 hash 路由（无需 vue-router）：
 *   #/workbench           工作台（侧栏任务列表 + 聊天）
 *   #/workbench/<taskId>  工作台并直达指定任务
 *   #/center              任务中心
 *   #/accounts            帐号中心（需要 accounts:manage，无权限自动回落到工作台）
 * 其它未知地址一律回落到工作台。
 */

export type AppView = 'workbench' | 'center' | 'accounts';

export interface HashRoute {
  view: AppView;
  /** 工作台路由携带的任务 ID（`#/workbench/<taskId>`） */
  questionId: string | null;
}

export function parseHash(hash: string): HashRoute {
  const raw = String(hash || '').replace(/^#/, '').replace(/^\/+/, '');
  const parts = raw.split('/').filter((part) => part.length > 0);
  const head = (parts[0] || '').toLowerCase();
  if (head === 'center') return { view: 'center', questionId: null };
  if (head === 'accounts') return { view: 'accounts', questionId: null };
  if (head === 'workbench') {
    let questionId: string | null = null;
    if (parts[1]) {
      try {
        questionId = decodeURIComponent(parts[1]);
      } catch {
        questionId = parts[1];
      }
    }
    return { view: 'workbench', questionId };
  }
  return { view: 'workbench', questionId: null };
}

export function buildHash(view: AppView, questionId?: string | null): string {
  if (view === 'center') return '#/center';
  if (view === 'accounts') return '#/accounts';
  return questionId ? `#/workbench/${encodeURIComponent(questionId)}` : '#/workbench';
}

/** 路由权限收敛：无帐号管理权限时，帐号中心路由一律回落到工作台 */
export function resolveRoute(route: HashRoute, canManageAccounts: boolean): HashRoute {
  if (route.view === 'accounts' && !canManageAccounts) return { view: 'workbench', questionId: null };
  return route;
}
