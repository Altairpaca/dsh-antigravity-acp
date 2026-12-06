import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }

export type TextKey = keyof typeof en.ui
export type Translate = (key: TextKey, values?: Record<string, unknown>) => string
export const dictionaries = {
  en: en.ui,
  zh: zh.ui satisfies Record<TextKey, string>,
} satisfies Record<string, Record<string, string>>

export const modeLabels = { default: 'modeDefault', 'accept-edits': 'modeAcceptEdits', plan: 'modePlan' } as const
