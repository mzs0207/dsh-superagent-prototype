/** Only literals from this vocabulary may enter supervision. Never splice matches, filenames or tool text into the result. */
const areas = [
  ['网关', /网关|kong|gateway/i], ['客户端', /客户端|前端|页面|client|frontend|\.tsx\b|\.vue\b/i],
  ['数据库', /数据库|库表|迁移|sql|alembic|migration/i], ['消息', /消息|通知|inbox|notification/i],
  ['邮件', /邮件|邮箱|发信|email|mailer/i], ['缓存', /缓存|redis|cache/i], ['鉴权', /鉴权|权限|认证|permission|oauth/i],
  ['接口', /接口|路由|路径|别名|router|endpoint|api\b/i], ['文档', /文档|说明书|readme|\.md\b/i],
  ['测试', /测试|回归|pytest|vitest|\btests?\b/i], ['发布', /部署|发布|deploy|jenkins/i],
] as const
const objectives = [
  ['兼容旧路径', /别名|旧路径|旧接口|旧版|双前缀|alias/i], ['保留请求参数', /请求体|参数|请求头|query|header/i],
  ['返回结构', /响应|返回值|返回格式|字段|response/i], ['状态过滤', /过滤|已删除|排除|filter/i],
  ['错误处理', /报错|异常|错误|失败|不生效|\b[45]\d\d\b|error/i], ['耗时', /慢|延迟|耗时|性能|超时|latency/i],
  ['复现验证', /复现|复验|验证|回归|verify/i], ['不部署', /(?:不要|不|禁止|无需)部署|do not deploy/i],
] as const

export type GoalScope = 'other' | 'diagnosis' | 'compatibility' | 'repair'
const verbs = { other: '其他', diagnosis: '只读核查', compatibility: '适配兼容', repair: '问题修复' }

export function summarizeGoal(scope: GoalScope, prose: string) {
  const parts: string[] = [verbs[scope]]
  for (const [label, pattern] of areas) {
    if (!pattern.test(prose)) continue
    const limited = ['仅限', '只改', '仅改', '只允许'].some(prefix => prose.includes(prefix + label))
    parts.push(limited ? `仅限${label}` : label)
  }
  for (const [label, pattern] of objectives) if (pattern.test(prose)) parts.push(label)
  return parts.join('；')
}

export function actionArea(target: string) {
  return areas.find(([, pattern]) => pattern.test(target))?.[0] ?? '未识别'
}
