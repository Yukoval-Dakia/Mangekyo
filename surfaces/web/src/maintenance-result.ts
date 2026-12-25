import { ApiError, type ResearchMaintenanceRunResponse } from './api';

const guidance: Readonly<Record<string, string>> = {
  care_paused: '安心暂停期间，教研团会暂停整理。',
  cloud_price_unavailable: '后台模型缺少匹配的计价。请让部署者核对后台路由、模型和输入输出费率后重试。',
  faculty_budget_exhausted: '今天的后台整理额度不足。请查看教研设置中的每日额度，或明天重试。',
  evidence_limit: '本轮整理超出支出上限，请缩小整理范围后重试。',
  model_unavailable: '请先在学习设置里连接可用的后台模型。',
  provider_not_authorized: '请在模型设置中核对工作区访问授权。',
  provider_configuration: '后台模型配置不可用，请在模型设置中核对配置后重试。',
  provider_unavailable: '后台模型服务不可用，请检查模型设置和连接后重试。',
  provider_timeout: '后台模型响应超时。请先核对调用记录，避免重复请求。',
  effect_outcome_unknown: '本次调用结果尚未确认，请先核对调用记录，避免重复请求。',
  source_withdrawn: '材料授权已变更，请先在材料中核对来源。',
  source_unconfirmed: '暂时无法确认材料访问权限，请稍后重试。',
  basis_stale: '学习依据已变化，请刷新后重试。',
  yielded_to_foreground: '已为前台学习让路，本次整理停止。空闲时可重试。',
  research_disabled: '后台教研已关闭或设置已变更，请核对教研设置。',
  exam_taper: '考试期间已暂停后台整理。',
  no_maintenance_needed: '目前没有需要整理的内容。',
  circuit_breaker_open: '整理已暂停，待有新的学习依据后再试。',
};

function stopped(code?: string) {
  if (code === 'maintenance_busy' || code === 'in_progress' || code === 'already_running')
    return '已有整理任务在运行，本次未排队。等前一任务结束后，请再次点击整理。';
  return (code && guidance[code]) || '本次整理未完成，请先查看 AI 运作中的调用记录。';
}

export function maintenanceResult(result: ResearchMaintenanceRunResponse & { failureCodes?: readonly string[] }) {
  if (!result.ran) return stopped(result.reason);
  if (result.failureCodes?.length) return stopped(result.failureCodes[0]);
  return result.proposedEdges > 0 ? `整理完成，已有 ${result.proposedEdges} 条知识关联待确认。` : '本次整理已完成。';
}

export const maintenanceError = (error: unknown) =>
  error instanceof ApiError && error.status === 404 ? '后台知识库巡检服务尚未启用。'
    : stopped(error instanceof ApiError ? error.code : undefined);
