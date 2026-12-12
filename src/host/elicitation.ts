/**
 * Pure mapping between an ACP `elicitation/create` form and DSH user questions.
 *
 * `agy` asks the user through ONE elicitation form whose JSON Schema encodes
 * every question twice:
 *
 * ```json
 * {
 *   "message": "The agent has 3 questions.",
 *   "requestedSchema": { "type": "object", "properties": {
 *     "q1":       { "type": "string", "title": "Which stack?", "oneOf": [
 *                     { "const": "1", "title": "(Recommended) TypeScript" },
 *                     { "const": "2", "title": "Python" } ] },
 *     "q1_other": { "type": "string", "title": "Other",
 *                   "description": "Optional free-form answer to: Which stack?" },
 *     "q2": { ... }, "q2_other": { ... },
 *     "q3": { ... }, "q3_other": { ... } } } }
 * ```
 *
 * Two consequences the naive "one property = one question" reading got wrong:
 *
 * - `q1_other` is not a question. It is the free-text companion ("Other") of
 *   `q1`, so counting properties asked the user 6 questions for 3 real ones, and
 *   the `message` ("The agent has 3 questions.") leaked in as question text.
 * - Options live in `oneOf[].const`/`title`, not in `enum`. Reading only `enum`
 *   dropped every choice agy offered, leaving plain text boxes.
 *
 * The answer side is the mirror image: DSH answers come back as a batch
 * (`{ answers: [{ id, selected[], custom? }] }`, one item per question) and must
 * be re-encoded into the schema: `selected` labels become the option `const`
 * values under their own property key, and `custom` text goes to the
 * `*_other` property (agy prefers it — verified against agy 1.5.27). A skipped
 * question is simply absent, which agy reports as "已跳过".
 */

/** One `oneOf`/`anyOf` branch of an elicitation form property. */
export interface ElicitationSchemaBranch {
  readonly const?: unknown
  readonly title?: string
  readonly description?: string
}

/** The subset of a JSON Schema property `agy` actually uses in a form. */
export interface ElicitationSchemaProperty {
  readonly type?: string
  readonly title?: string
  readonly description?: string
  readonly enum?: readonly unknown[]
  readonly oneOf?: readonly ElicitationSchemaBranch[]
  readonly anyOf?: readonly ElicitationSchemaBranch[]
  readonly items?: ElicitationSchemaProperty
}

/** The raw ACP request; only the fields this mapping reads. */
export interface ElicitationFormRequest {
  readonly message?: string
  readonly mode?: string
  readonly requestedSchema?: {
    readonly properties?: Record<string, ElicitationSchemaProperty>
    readonly required?: readonly string[]
  }
}

/** One question as DSH's `userQuestions.ask()` expects it. */
export interface ElicitationQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly options?: ReadonlyArray<{ label: string; description?: string }>
  readonly multiSelect?: boolean
}

/** Everything needed to turn DSH answers back into the ACP content object. */
export interface ElicitationPlan {
  readonly questions: readonly ElicitationQuestion[]
  /** Every legal property key of the form; anything else is dropped on the way back. */
  readonly schemaPropertyKeys: readonly string[]
  /** Question id → the `*_other` property that carries its free-form answer. */
  readonly freeFormKey: ReadonlyMap<string, string>
  /** Question id → (option label → the wire value to send back). */
  readonly choiceValues: ReadonlyMap<string, ReadonlyMap<string, unknown>>
  /** Question ids whose answer is a list of wire values. */
  readonly multiSelect: ReadonlySet<string>
  /** Question ids answered by raw text because the schema offered no choices. */
  readonly freeFormOnly: ReadonlySet<string>
  /** Schema type per property key, used to coerce free text. */
  readonly propertyTypes: ReadonlyMap<string, string>
  /** Lossy/Malformed spots worth surfacing; empty means a faithful mapping. */
  readonly notes: readonly string[]
}

/** One item of a DSH answer batch. */
export interface ElicitationAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

const FREE_FORM_SUFFIX = '_other'

function humanizeKey(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim()
  return words.length > 0 ? words[0]!.toUpperCase() + words.slice(1) : key
}

function branchesOf(prop: ElicitationSchemaProperty): readonly ElicitationSchemaBranch[] | undefined {
  if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) return prop.oneOf
  if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) return prop.anyOf
  return undefined
}

/** Choice branches for one property, including `enum` and `type: array` item forms. */
function choiceBranches(prop: ElicitationSchemaProperty): readonly ElicitationSchemaBranch[] {
  const direct = branchesOf(prop)
  if (direct) return direct
  if (Array.isArray(prop.enum)) return prop.enum.map(value => ({ const: value }))
  if (prop.type === 'array' && prop.items) {
    const nested = branchesOf(prop.items)
    if (nested) return nested
    if (Array.isArray(prop.items.enum)) return prop.items.enum.map(value => ({ const: value }))
  }
  return []
}

/**
 * Read one elicitation form into DSH questions plus the bookkeeping needed to
 * put the answers back. Never throws on an unexpected schema: an unreadable
 * form degrades to one free-text question taken from `message`, which is what
 * a schema-less `elicitation/create` means.
 */
export function planElicitationQuestions(request: ElicitationFormRequest): ElicitationPlan {
  const notes: string[] = []
  const message = typeof request.message === 'string' ? request.message.trim() : ''
  const properties = (request.requestedSchema?.properties ?? {}) as Record<string, ElicitationSchemaProperty>
  const schemaPropertyKeys = Object.keys(properties)
  const propertyTypes = new Map<string, string>()
  for (const [key, prop] of Object.entries(properties)) {
    if (typeof prop?.type === 'string') propertyTypes.set(key, prop.type)
  }

  // Companion free-form fields: `q1_other` belongs to `q1`. A companion whose
  // base question is absent is just a free-form question of its own.
  const freeFormKey = new Map<string, string>()
  for (const key of schemaPropertyKeys) {
    if (!key.endsWith(FREE_FORM_SUFFIX)) continue
    const base = key.slice(0, -FREE_FORM_SUFFIX.length)
    if (base && Object.hasOwn(properties, base)) freeFormKey.set(base, key)
  }
  const companionKeys = new Set(freeFormKey.values())

  const questions: ElicitationQuestion[] = []
  const choiceValues = new Map<string, ReadonlyMap<string, unknown>>()
  const multiSelect = new Set<string>()
  const freeFormOnly = new Set<string>()

  for (const [key, prop] of Object.entries(properties)) {
    if (companionKeys.has(key)) continue
    const title = typeof prop?.title === 'string' ? prop.title.trim() : ''
    const description = typeof prop?.description === 'string' ? prop.description.trim() : ''
    const branches = choiceBranches(prop ?? {})
    const byLabel = new Map<string, unknown>()
    const options: Array<{ label: string; description?: string }> = []
    for (const [index, branch] of branches.entries()) {
      const rawLabel = typeof branch.title === 'string' && branch.title.trim()
        ? branch.title.trim()
        : branch.const !== undefined
          ? String(branch.const)
          : ''
      // DSH identifies an option by its label, so labels must be unique per
      // question or the answer cannot be mapped back to a single `const`.
      let label = rawLabel || `Option ${index + 1}`
      if (!label) label = `Option ${index + 1}`
      let unique = label
      for (let n = 2; byLabel.has(unique); n += 1) unique = `${label} (${n})`
      if (unique !== label) notes.push(`${key}: duplicate option label "${label}" renamed to "${unique}"`)
      byLabel.set(unique, branch.const !== undefined ? branch.const : rawLabel)
      options.push({
        label: unique,
        ...(typeof branch.description === 'string' && branch.description.trim()
          ? { description: branch.description.trim() }
          : {}),
      })
    }

    const isMulti = prop?.type === 'array'
    // A question with no title/description has to borrow the form message for
    // context; a titled one must NOT repeat it, or the boilerplate ("The agent
    // has 3 questions.") reads as part of every question.
    const question = title || description || humanizeKey(key)
    if (!title && !description && message) notes.push(`${key}: no title/description; using the form message as detail`)

    if (byLabel.size === 0) freeFormOnly.add(key)

    questions.push({
      id: key,
      question,
      ...(!title && !description && message ? { detail: message } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(isMulti && options.length > 0 ? { multiSelect: true } : {}),
    })
    if (byLabel.size > 0) choiceValues.set(key, byLabel)
    if (isMulti && options.length > 0) multiSelect.add(key)
  }

  if (questions.length === 0) {
    // Schema-less / url mode elicitation: the message IS the question.
    const fallback = message || 'Antigravity needs an answer to continue.'
    questions.push({ id: 'response', question: fallback })
    freeFormOnly.add('response')
    notes.push('no form properties; falling back to one free-text question')
    return {
      questions,
      // `response` is not a schema key, so the answer is kept (see buildElicitationContent).
      schemaPropertyKeys: [...schemaPropertyKeys],
      freeFormKey,
      choiceValues,
      multiSelect,
      freeFormOnly,
      propertyTypes,
      notes,
    }
  }

  return {
    questions,
    schemaPropertyKeys,
    freeFormKey,
    choiceValues,
    multiSelect,
    freeFormOnly,
    propertyTypes,
    notes,
  }
}

function normalizeAnswerItems(raw: unknown): { items: ElicitationAnswerItem[]; legacyRecord: boolean } {
  if (Array.isArray(raw)) {
    const items: ElicitationAnswerItem[] = []
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      if (!id) continue
      const selected = Array.isArray(record.selected)
        ? record.selected.filter((value): value is string => typeof value === 'string')
        : []
      const custom = typeof record.custom === 'string' && record.custom.trim() ? record.custom.trim() : undefined
      items.push({ id, selected, ...(custom !== undefined ? { custom } : {}) })
    }
    return { items, legacyRecord: false }
  }
  if (raw !== null && typeof raw === 'object') {
    // Legacy/alternate answerers hand back a bare `{ questionId: value }` record.
    const items: ElicitationAnswerItem[] = []
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === undefined || value === null) continue
      const selected = Array.isArray(value)
        ? value.map(entry => String(entry))
        : typeof value === 'string'
          ? [value]
          : [String(value)]
      items.push({ id, selected })
    }
    return { items, legacyRecord: true }
  }
  return { items: [], legacyRecord: false }
}

function coerceFreeText(type: string | undefined, value: string): unknown {
  if (type === 'boolean') {
    if (value === 'true') return true
    if (value === 'false') return false
    return value
  }
  if (type === 'number' || type === 'integer') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : value
  }
  return value
}

/**
 * Encode DSH's answer batch back into the form's `content` object.
 *
 * `issues` lists every answer that could not be represented faithfully (an
 * unknown question id, a label agy never offered, an unparsable number). The
 * caller logs them; a silent mismatch is what made "did the answer reach agy?"
 * unanswerable.
 */
export function buildElicitationContent(
  plan: ElicitationPlan,
  rawAnswers: unknown,
): { content: Record<string, unknown>; issues: string[] } {
  const issues: string[] = []
  const content: Record<string, unknown> = {}
  const { items, legacyRecord } = normalizeAnswerItems(rawAnswers)
  const known = new Set(plan.schemaPropertyKeys)
  const byId = new Map(plan.questions.map(question => [question.id, question]))

  for (const item of items) {
    if (!byId.has(item.id)) {
      // Legacy records enumerate schema keys directly, including `*_other`.
      const otherBase = [...plan.freeFormKey.entries()].find(([, other]) => other === item.id)?.[0]
      const freeText = item.selected.join('\n').trim()
      if (legacyRecord && otherBase && freeText) {
        content[item.id] = freeText
        continue
      }
      if (legacyRecord && known.has(item.id)) {
        // A legacy record may carry an option label instead of its wire value.
        const labelValue = plan.choiceValues.get(item.id)?.get(freeText)
        content[item.id] = labelValue !== undefined
          ? labelValue
          : coerceFreeText(plan.propertyTypes.get(item.id), freeText)
        continue
      }
      issues.push(`answer for unknown question "${item.id}" dropped`)
      continue
    }

    const values = [...plan.choiceValues.get(item.id)?.entries() ?? []]
    const valueByLabel = new Map(values)
    const selectedValues: unknown[] = []
    for (const label of item.selected) {
      if (valueByLabel.has(label)) {
        selectedValues.push(valueByLabel.get(label))
        continue
      }
      if (values.length > 0) {
        issues.push(`question "${item.id}": selected label "${label}" is not an offered option`)
        selectedValues.push(label)
      } else {
        selectedValues.push(coerceFreeText(plan.propertyTypes.get(item.id), label))
      }
    }

    const otherKey = plan.freeFormKey.get(item.id)
    if (item.custom !== undefined) {
      const custom = item.custom
      if (otherKey) content[otherKey] = custom
      else if (selectedValues.length === 0) {
        content[item.id] = plan.multiSelect.has(item.id)
          ? [coerceFreeText(plan.propertyTypes.get(item.id), custom)]
          : coerceFreeText(plan.propertyTypes.get(item.id), custom)
      } else {
        issues.push(`question "${item.id}": free-text answer dropped because the form has no "${item.id}${FREE_FORM_SUFFIX}" property`)
      }
    }

    if (selectedValues.length > 0) {
      content[item.id] = plan.multiSelect.has(item.id) ? selectedValues : selectedValues[0]
    }
  }

  for (const key of Object.keys(content)) {
    if (!known.has(key)) {
      // The one legitimate exception: a schema-less form's synthetic id.
      if (key === 'response' && plan.questions.length === 1 && plan.questions[0]!.id === 'response') continue
      issues.push(`content key "${key}" is not in the form schema`)
      delete content[key]
    }
  }

  return { content, issues }
}

/**
 * Compact, log-safe view of one elicitation round trip: what agy asked (and
 * which options it offered) on the way in, and the exact `content` sent back.
 */
export function summarizeElicitation(
  message: string,
  plan: ElicitationPlan,
  content: Record<string, unknown>,
): Record<string, unknown> {
  return {
    formMessage: message,
    questions: plan.questions.map(question => ({
      id: question.id,
      question: question.question,
      options: question.options?.map(option => option.label) ?? [],
      ...(question.multiSelect ? { multiSelect: true } : {}),
    })),
    content,
    ...(plan.notes.length > 0 ? { notes: plan.notes } : {}),
  }
}
