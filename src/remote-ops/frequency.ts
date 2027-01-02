/** Only the cadence is parsed. The operator selects the actual template and confirms the normalized time. */
export function parseFrequency(input: string): string | undefined {
  const text = input.normalize('NFKC').trim()
  if (text.match(/每/g)?.length === 1 || !text.includes('每')) {
    const minutes = /^(?:每隔?\s*)?(\d{1,4})\s*(?:分钟|分|m)(?:检查.*)?$/i.exec(text)
    if (minutes && +minutes[1]! >= 5 && +minutes[1]! <= 1440) return `${+minutes[1]!}m`
    const daily = /^(?:每天|每日)?\s*(上午|下午|晚上)?\s*([0-9]{1,2}|[零一二三四五六七八九十])(?:点(?:(\d{1,2})分)?|:(\d{2}))(?:检查.*)?$/.exec(text)
    if (daily) {
      const hour = Number.isNaN(+daily[2]!) ? '零一二三四五六七八九十'.indexOf(daily[2]!) : +daily[2]!
      const minute = Number(daily[3] ?? daily[4] ?? 0)
      if (hour > 23 || minute > 59 || daily[1] && (hour < 1 || hour > 12)) return
      const h = daily[1] ? hour % 12 + (daily[1] === '上午' ? 0 : 12) : hour
      return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    }
  }
}

export function nextRun(frequency: string, now: number) {
  if (frequency.endsWith('m')) return now + Number(frequency.slice(0, -1)) * 60_000
  const at = new Date(now)
  at.setHours(Number(frequency.slice(0, 2)), Number(frequency.slice(3)), 0, 0)
  if (+at <= now) at.setDate(at.getDate() + 1)
  return +at
}
