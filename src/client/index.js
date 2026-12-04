window.__ModuleLoader__.load({
  id: 'dsh-antigravity-native',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const namespace = 'antigravityNative'
    const configNamespace = 'antigravity-native'
    const dictionaries = {
      en: {
        nav: 'Antigravity',
        title: 'Antigravity preferences',
        intro: 'Configure the existing agy CLI connection. No authentication credentials are stored here.',
        loading: 'Loading Antigravity preferences',
        unavailable: 'Antigravity preferences are unavailable. Enable the plugin and reload this page.',
        readOnly: 'This profile is read-only. You can review the values but cannot save changes.',
        save: 'Save changes',
        saving: 'Saving…',
        discard: 'Discard changes',
        saveFailed: 'Could not save these preferences. Your entries are still here; try again.',
        externalChange: 'A field you edited changed elsewhere. Your draft is preserved; review it before saving.',
        titleGroup: 'Session titles',
        generateTitle: 'Generate titles with Antigravity',
        generateTitleHint: 'Use an independent agy Utility Session for model-backed DSH titles. When off, DSH keeps its fallback title.',
        displayGroup: 'Chat display',
        showToolUpdates: 'Show tool and plan progress in thinking',
        showToolUpdatesHint: 'Append compact ACP tool call and plan status summaries into the collapsible thinking section.',
        titleRiskTitle: 'Enable Antigravity title generation?',
        titleRiskBody: 'DSH sends the title prompt and selected conversation text to a separate agy session using your existing login. This may consume quota and sends that content to the upstream model provider.',
        titleRiskTerms: 'Personal-subscription use remains subject to the provider’s terms. This integration is not endorsed by Google.',
        titleRiskNote: 'Confirmation stages the switch only. Select Save changes to apply it.',
        titleRiskCancel: 'Cancel',
        titleRiskConfirm: 'I understand, enable',
        discoveryWorkspace: 'Discovery workspace',
        discoveryWorkspaceHint: 'Model discovery and Utility requests use this directory. Leave it empty to use the DSH process working directory.',
        discoveryWorkspaceLockedHint: 'The saved directory still applies to model discovery. Enable title generation to edit it.',
        discoveryWorkspacePlaceholder: 'DSH process working directory',
        connectionGroup: 'Connection',
        binaryPath: 'agy executable',
        binaryPathHint: 'Executable name or absolute path of the existing Antigravity CLI.',
        invalidBinaryPath: 'Enter an executable name or path',
        subagentRoute: 'Native DSH subagent model',
        subagentRouteHint: 'Enter a DSH provider/model to let agy delegate in this workspace. Leave blank to disable delegation.',
        invalidSubagentRoute: 'Enter a non-Antigravity DSH provider/model',
        failedReasoning: 'Thinking from interrupted Antigravity response',
        sandbox: 'Use the agy sandbox',
        sandboxHint: 'Pass --sandbox to every agy acp process.',
        allowNonLocalhost: 'Allow non-localhost deployments',
        allowNonLocalhostHint: 'Allow model discovery and prompts when the DSH Web listener binds beyond localhost. agy still uses the Host machine’s existing login.',
        limitsGroup: 'Request limits',
        requestTimeoutMs: 'ACP request timeout',
        requestTimeoutMsHint: 'Milliseconds allowed for ACP initialization and model configuration.',
        stopGraceMs: 'Process stop grace',
        stopGraceMsHint: 'Milliseconds to wait for EOF before terminating a managed process.',
        contextWindow: 'Context window metadata',
        contextWindowHint: 'Conservative token count reported to DSH for routing.',
        maxPromptBytes: 'Maximum Utility prompt bytes',
        maxPromptBytesHint: 'Largest serialized Utility request accepted by the plugin.',
        invalidNumber: 'Enter a positive integer no greater than 2147483647',
      },
      zh: {
        nav: 'Antigravity',
        title: 'Antigravity 偏好设置',
        intro: '配置现有 agy CLI 连接，这里不保存任何认证凭据。',
        loading: '正在加载 Antigravity 偏好设置',
        unavailable: 'Antigravity 偏好设置不可用，请启用插件后重新加载此页面',
        readOnly: '当前 Profile 为只读，可查看配置但不能保存修改。',
        save: '保存更改',
        saving: '正在保存…',
        discard: '放弃更改',
        saveFailed: '无法保存偏好设置，输入内容已保留，请重试',
        externalChange: '你编辑过的字段已在其他地方发生变化。草稿已保留，请检查后保存。',
        titleGroup: 'Session 标题',
        generateTitle: '使用 Antigravity 生成标题',
        generateTitleHint: '通过独立的 agy Utility Session 生成 DSH 标题。关闭后，DSH 保留回退标题。',
        displayGroup: '对话展示',
        showToolUpdates: '在思考过程展示工具与计划进度',
        showToolUpdatesHint: '将 ACP 的工具调用与 Plan 状态摘要精简追加到可折叠的思考过程区域中。',
        titleRiskTitle: '要启用 Antigravity 标题生成吗？',
        titleRiskBody: 'DSH 会通过现有登录，把标题提示词和相关对话文本发送到独立的 agy 会话。这会向上游模型提供方传输相关内容，并可能消耗配额。',
        titleRiskTerms: '个人订阅的使用仍受提供方条款约束。本集成未获得 Google 官方认可。',
        titleRiskNote: '确认只会将开关放入草稿，仍需点击“保存更改”才会生效。',
        titleRiskCancel: '取消',
        titleRiskConfirm: '我已了解，启用',
        discoveryWorkspace: 'Discovery 工作区',
        discoveryWorkspaceHint: '模型发现和 Utility 请求使用此目录。留空时使用 DSH 进程工作目录。',
        discoveryWorkspaceLockedHint: '已保存的目录仍用于模型发现；启用标题生成后可编辑。',
        discoveryWorkspacePlaceholder: 'DSH 进程工作目录',
        connectionGroup: '连接',
        binaryPath: 'agy 可执行文件',
        binaryPathHint: '现有 Antigravity CLI 的可执行文件名或绝对路径。',
        invalidBinaryPath: '请输入可执行文件名或路径',
        subagentRoute: 'DSH 原生子代理模型',
        subagentRouteHint: '填写 DSH 的 provider/model，允许 agy 在当前工作区派发原生子代理。留空关闭。',
        invalidSubagentRoute: '请输入非 Antigravity 的 DSH provider/model',
        failedReasoning: 'Antigravity 中断前的思考',
        sandbox: '使用 agy 沙箱',
        sandboxHint: '向每个 agy acp 进程传递 --sandbox。',
        allowNonLocalhost: '允许非 localhost 部署',
        allowNonLocalhostHint: '当 DSH Web 监听地址超出 localhost 时，允许模型发现和对话请求。agy 仍使用 Host 所在机器的现有登录。',
        limitsGroup: '请求限制',
        requestTimeoutMs: 'ACP 请求超时',
        requestTimeoutMsHint: 'ACP 初始化和模型配置允许的毫秒数。',
        stopGraceMs: '进程停止宽限',
        stopGraceMsHint: '终止托管进程前等待 EOF 的毫秒数。',
        contextWindow: '上下文窗口元数据',
        contextWindowHint: '提供给 DSH 用于路由的保守 Token 数量。',
        maxPromptBytes: 'Utility 提示词字节上限',
        maxPromptBytesHint: '插件接受的序列化 Utility 请求最大字节数。',
        invalidNumber: '请输入不大于 2147483647 的正整数',
      },
    }
    const numberFields = ['requestTimeoutMs', 'stopGraceMs', 'contextWindow', 'maxPromptBytes']

    function toDraft(value) {
      return {
        generateTitle: value.generateTitle === true,
        showToolUpdates: value.showToolUpdates !== false,
        binaryPath: value.binaryPath ?? '',
        discoveryWorkspace: value.discoveryWorkspace ?? '',
        sandbox: value.sandbox !== false,
        allowNonLocalhost: value.allowNonLocalhost === true,
        subagentRoute: value.subagentRoute ?? '',
        requestTimeoutMs: String(value.requestTimeoutMs ?? ''),
        stopGraceMs: String(value.stopGraceMs ?? ''),
        contextWindow: String(value.contextWindow ?? ''),
        maxPromptBytes: String(value.maxPromptBytes ?? ''),
      }
    }

    function validation(draft) {
      const errors = {}
      if (!draft.binaryPath.trim()) errors.binaryPath = true
      if (draft.subagentRoute.trim()) {
        const route = /^([\w.-]+)\/([^\s]+)$/.exec(draft.subagentRoute.trim())
        if (!route || /antigravity|(^|[-_.])agy($|[-_.])/i.test(route[1])) errors.subagentRoute = true
      }
      for (const key of numberFields) {
        const value = Number(draft[key])
        if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) errors[key] = true
      }
      return errors
    }

    function operations(edits, host) {
      const ops = []
      for (const [key, edit] of Object.entries(edits)) {
        if (edit.value === host[key]) continue
        if (key === 'discoveryWorkspace' || key === 'subagentRoute') {
          ops.push(edit.value.trim()
            ? { op: 'set', path: [key], value: key === 'subagentRoute' ? edit.value.trim() : edit.value }
            : { op: 'unset', path: [key] })
        } else {
          ops.push({ op: 'set', path: [key], value: numberFields.includes(key) ? Number(edit.value) : edit.value })
        }
      }
      return ops
    }

    function TextField(props) {
      const messageId = `${props.id}-message`
      const invalid = props.invalid === true
      return h('div', { className: 'agy-native-field' },
        h('div', { className: 'agy-native-field-head' },
          h('label', { className: 'agy-native-label', htmlFor: props.id }, props.label),
        ),
        h('input', {
          id: props.id,
          className: 'agy-native-input',
          type: 'text',
          inputMode: props.numeric ? 'numeric' : undefined,
          autoComplete: 'off',
          spellCheck: false,
          value: props.value,
          placeholder: props.placeholder ?? '',
          disabled: props.disabled,
          readOnly: props.readOnly,
          'aria-invalid': invalid || undefined,
          'aria-describedby': messageId,
          onChange: event => props.onChange(event.target.value),
        }),
        h('p', {
          id: messageId,
          className: invalid ? 'agy-native-invalid' : 'agy-native-hint',
        }, invalid ? props.invalidLabel : props.hint),
      )
    }

    function SwitchField(props) {
      const hintId = `${props.id}-hint`
      return h('div', { className: 'agy-native-field' },
        h('div', { className: 'agy-native-field-head' },
          h('label', { className: 'agy-native-label', htmlFor: props.id }, props.label),
          h('button', {
            id: props.id,
            className: 'agy-native-switch',
            type: 'button',
            role: 'switch',
            'aria-checked': props.checked,
            'aria-label': props.label,
            'aria-describedby': hintId,
            disabled: props.disabled,
            onClick: () => props.onChange(!props.checked),
          }, h('span', { className: 'agy-native-thumb' })),
        ),
        h('p', { id: hintId, className: 'agy-native-hint' }, props.hint),
      )
    }

    function Group({ title, children }) {
      return h('section', { className: 'agy-native-group' },
        h('h3', { className: 'agy-native-group-title' }, title), children)
    }

    function TitleRiskDialog(props) {
      const cancelRef = React.useRef(null)
      const confirmRef = React.useRef(null)
      const dialogRef = React.useRef(null)
      const latest = React.useRef(props)
      latest.current = props
      React.useEffect(() => {
        const previous = document.activeElement
        cancelRef.current?.focus()
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopImmediatePropagation()
            latest.current.onCancel()
            return
          }
          if (event.key !== 'Tab') return
          const first = cancelRef.current
          const last = confirmRef.current
          if (!first || !last) return
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          } else if (!dialogRef.current?.contains(document.activeElement)) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          if (previous?.isConnected) previous.focus()
        }
      }, [])
      const { t } = props
      return ReactDOM.createPortal(h('div', { className: 'agy-native-risk-root', role: 'presentation' },
        h('div', { className: 'agy-native-risk-mask', 'aria-hidden': true, onClick: props.onCancel }),
        h('div', {
          ref: dialogRef,
          className: 'agy-native-risk-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'antigravity-title-risk-title',
          'aria-describedby': 'antigravity-title-risk-body',
          tabIndex: -1,
          'data-shortcut-modal': 'antigravity-title-risk',
        },
          h('div', { className: 'agy-native-risk-content' },
            h('h2', { id: 'antigravity-title-risk-title', className: 'agy-native-risk-title' }, t('titleRiskTitle')),
            h('div', { id: 'antigravity-title-risk-body', className: 'agy-native-risk-body' },
              h('p', null, t('titleRiskBody')),
              h('p', null, t('titleRiskTerms')),
              h('p', { className: 'agy-native-risk-note' }, t('titleRiskNote')),
            ),
          ),
          h('div', { className: 'agy-native-risk-footer' },
            h('button', { ref: cancelRef, type: 'button', className: 'agy-native-secondary-button', onClick: props.onCancel }, t('titleRiskCancel')),
            h('button', { ref: confirmRef, type: 'button', className: 'agy-native-primary-button', onClick: props.onConfirm }, t('titleRiskConfirm')),
          ),
        ),
      ), document.body)
    }

    function Editor(props) {
      const { t } = props
      const [edits, setEdits] = React.useState({})
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const [titleRiskOpen, setTitleRiskOpen] = React.useState(false)
      const host = toDraft(props.value)
      const draft = {
        ...host,
        ...Object.fromEntries(Object.entries(edits).map(([key, edit]) => [key, edit.value])),
      }
      const errors = validation(draft)
      const invalid = Object.keys(errors).length > 0
      const pendingOperations = operations(edits, host)
      const dirty = pendingOperations.length > 0
      const conflict = Object.entries(edits).some(([key, edit]) =>
        host[key] !== edit.base && host[key] !== edit.value)
      const disabled = saving || !props.writable
      const edit = (key, value) => {
        setFailed(false)
        setEdits(current => {
          if (value === host[key]) {
            const next = { ...current }
            delete next[key]
            return next
          }
          return { ...current, [key]: { value, base: current[key]?.base ?? host[key] } }
        })
      }
      const save = () => {
        if (disabled || invalid || !dirty) return
        setFailed(false)
        setSaving(true)
        void Promise.resolve()
          .then(() => props.save(pendingOperations, props.revision))
          .then(accepted => {
            setFailed(!accepted)
            if (accepted) setEdits({})
          }, () => { setFailed(true) })
          .finally(() => { setSaving(false) })
      }
      return h('form', {
        className: 'agy-native-form',
        onSubmit: event => { event.preventDefault(); save() },
      },
        !props.writable ? h('p', { className: 'agy-native-notice', role: 'status' }, t('readOnly')) : null,
        conflict ? h('p', { className: 'agy-native-conflict', role: 'status' }, t('externalChange')) : null,
        h(Group, { title: t('titleGroup') },
          h(SwitchField, {
            id: 'antigravity-generateTitle',
            label: t('generateTitle'),
            hint: t('generateTitleHint'),
            checked: draft.generateTitle,
            disabled,
            onChange: value => {
              if (value) setTitleRiskOpen(true)
              else edit('generateTitle', false)
            },
          }),
          h(TextField, {
            id: 'antigravity-discoveryWorkspace',
            label: t('discoveryWorkspace'),
            hint: t(draft.generateTitle ? 'discoveryWorkspaceHint' : 'discoveryWorkspaceLockedHint'),
            placeholder: t('discoveryWorkspacePlaceholder'),
            value: draft.discoveryWorkspace,
            disabled: saving,
            readOnly: !props.writable || !draft.generateTitle,
            onChange: value => edit('discoveryWorkspace', value),
          }),
        ),
        h(Group, { title: t('displayGroup') },
          h(SwitchField, {
            id: 'antigravity-showToolUpdates',
            label: t('showToolUpdates'),
            hint: t('showToolUpdatesHint'),
            checked: draft.showToolUpdates,
            disabled,
            onChange: value => edit('showToolUpdates', value),
          }),
        ),
        h(Group, { title: t('connectionGroup') },
          h(TextField, {
            id: 'antigravity-binaryPath',
            label: t('binaryPath'),
            hint: t('binaryPathHint'),
            invalidLabel: t('invalidBinaryPath'),
            invalid: errors.binaryPath,
            value: draft.binaryPath,
            disabled: saving,
            readOnly: !props.writable,
            onChange: value => edit('binaryPath', value),
          }),
          h(SwitchField, {
            id: 'antigravity-sandbox',
            label: t('sandbox'),
            hint: t('sandboxHint'),
            checked: draft.sandbox,
            disabled,
            onChange: value => edit('sandbox', value),
          }),
          h(SwitchField, {
            id: 'antigravity-allowNonLocalhost',
            label: t('allowNonLocalhost'),
            hint: t('allowNonLocalhostHint'),
            checked: draft.allowNonLocalhost,
            disabled,
            onChange: value => edit('allowNonLocalhost', value),
          }),
        ),
        h(Group, { title: t('subagentRoute') },
          h(TextField, {
            id: 'antigravity-subagentRoute',
            label: t('subagentRoute'),
            hint: t('subagentRouteHint'),
            invalidLabel: t('invalidSubagentRoute'),
            invalid: errors.subagentRoute,
            value: draft.subagentRoute,
            disabled: saving,
            readOnly: !props.writable,
            onChange: value => edit('subagentRoute', value),
          }),
        ),
        h(Group, { title: t('limitsGroup') },
          numberFields.map(key => h(TextField, {
            key,
            id: `antigravity-${key}`,
            label: t(key),
            hint: t(`${key}Hint`),
            invalidLabel: t('invalidNumber'),
            invalid: errors[key],
            numeric: true,
            value: draft[key],
            disabled: saving,
            readOnly: !props.writable,
            onChange: value => edit(key, value),
          })),
        ),
        h('div', { className: 'agy-native-footer' },
          failed ? h('p', { className: 'agy-native-invalid', role: 'alert' }, t('saveFailed')) : null,
          h('button', {
            type: 'button',
            className: 'agy-native-secondary-button',
            disabled: disabled || !dirty,
            onClick: () => { setFailed(false); setEdits({}) },
          }, t('discard')),
          h('button', {
            type: 'submit',
            className: 'agy-native-primary-button',
            disabled: disabled || !dirty || invalid,
          }, saving ? t('saving') : t('save')),
        ),
        titleRiskOpen ? h(TitleRiskDialog, {
          t,
          onCancel: () => { setTitleRiskOpen(false) },
          onConfirm: () => {
            edit('generateTitle', true)
            setTitleRiskOpen(false)
          },
        }) : null,
      )
    }

    function SettingsSection(props) {
      const snapshot = props.useSettings(value => value)
      const { t } = props
      let content
      if (snapshot.status === 'loading') {
        content = h('div', { className: 'agy-native-loading', role: 'status', 'aria-label': t('loading') },
          h('span', { className: 'agy-native-spinner' }))
      } else if (snapshot.status !== 'ready' || snapshot.value === undefined) {
        content = h('p', { className: 'agy-native-notice', role: 'status' }, t('unavailable'))
      } else {
        content = h(Editor, {
          value: snapshot.value,
          revision: snapshot.revision,
          writable: snapshot.writable,
          save: props.save,
          t,
        })
      }
      return h('div', { className: 'agy-native-page' },
        h('style', null, styles),
        h('header', { className: 'agy-native-header' },
          h('h2', { className: 'agy-native-title' }, t('title')),
          h('p', { className: 'agy-native-intro' }, t('intro')),
        ),
        content,
      )
    }

    const styles = `
      .agy-native-page { display: flex; flex-direction: column; width: 100%; max-width: 720px; color: var(--dsw-alias-label-primary); }
      .agy-native-header { margin-bottom: 16px; }
      .agy-native-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
      .agy-native-intro { margin: 6px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
      .agy-native-form { display: flex; flex-direction: column; }
      .agy-native-group { padding: 16px 0 4px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .agy-native-group-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
      .agy-native-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
      .agy-native-field + .agy-native-field { border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .agy-native-field-head { display: flex; align-items: center; gap: 12px; min-height: 24px; }
      .agy-native-label { flex: 1; min-width: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
      .agy-native-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
      .agy-native-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
      .agy-native-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
      .agy-native-input[readonly] { color: var(--dsw-alias-label-secondary); }
      .agy-native-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
      .agy-native-hint, .agy-native-invalid, .agy-native-notice { margin: 0; font-size: 12px; line-height: 18px; }
      .agy-native-hint, .agy-native-notice { color: var(--dsw-alias-label-tertiary); }
      .agy-native-invalid { color: var(--dsw-alias-state-error-primary); }
      .agy-native-notice { margin-bottom: 12px; }
      .agy-native-conflict { margin: 0 0 12px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-warn-label); }
      .agy-native-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l3); cursor: pointer; }
      .agy-native-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
      .agy-native-switch:disabled { cursor: default; opacity: 0.5; }
      .agy-native-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .agy-native-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; corner-shape: round; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
      .agy-native-switch[aria-checked='false'] .agy-native-thumb { background: var(--dsw-alias-switch-thumb); }
      .agy-native-switch[aria-checked='true'] .agy-native-thumb { transform: translateX(16px); }
      .agy-native-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 16px; }
      .agy-native-footer .agy-native-invalid { flex: 1 1 240px; }
      .agy-native-primary-button, .agy-native-secondary-button { box-sizing: border-box; border-radius: var(--dsw-radius-md); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; }
      .agy-native-primary-button { border: 1px solid transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }
      .agy-native-secondary-button { border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); }
      .agy-native-primary-button:disabled, .agy-native-secondary-button:disabled { opacity: 0.4; cursor: default; }
      .agy-native-primary-button:focus-visible, .agy-native-secondary-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
      .agy-native-risk-root { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px; }
      .agy-native-risk-mask { position: absolute; inset: var(--dsh-frame-chrome-top, 0px) 0 0; background: var(--dsw-alias-bg-mask-1); backdrop-filter: var(--dsw-mask-blur); }
      .agy-native-risk-dialog { box-sizing: border-box; position: relative; display: flex; flex-direction: column; gap: 20px; width: min(420px, 100%); max-height: 100%; padding: 22px 0 24px; overflow: auto; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); }
      .agy-native-risk-dialog:focus { outline: none; }
      .agy-native-risk-content { padding: 0 24px; }
      .agy-native-risk-title { margin: 0 0 12px; font-size: 16px; line-height: 24px; font-weight: 500; }
      .agy-native-risk-body { font-size: 13px; line-height: 20px; }
      .agy-native-risk-body p { margin: 0; }
      .agy-native-risk-body p + p { margin-top: 12px; }
      .agy-native-risk-note { color: var(--dsw-alias-label-secondary); }
      .agy-native-risk-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 0 24px; }
      .agy-native-loading { display: flex; justify-content: center; padding: 32px; }
      .agy-native-spinner { box-sizing: border-box; width: 20px; height: 20px; border: 2px solid var(--dsw-alias-border-l3); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: agy-native-spin 800ms linear infinite; }
      @keyframes agy-native-spin { to { transform: rotate(360deg); } }
      @media (pointer: coarse) { .agy-native-input { height: 40px; font-size: 16px; line-height: 24px; } }
      @media (prefers-reduced-motion: reduce) { .agy-native-thumb { transition: none; } .agy-native-spinner { animation-duration: 1600ms; } }
    `

    const PROVIDER = 'antigravity-native'
    const ROUTE = 'antigravity-native/request-route'
    const KIND = 'antigravity-native/failed-reasoning'
    const SLOT = 'conversation.chat.node'
    const startMatch = event => ({ id: String(event.seq), role: 'start' })
    const unchanged = context => context.state
    function failedReasoning(stream) {
      if (!Array.isArray(stream)) return []
      const blocks = new Map()
      let finish
      function reasoningBlock(index) {
        if (!Number.isSafeInteger(index) || index < 0) return undefined
        if (!blocks.has(index)) blocks.set(index, { parts: [] })
        return blocks.get(index)
      }
      function append(index, texts) {
        if (!Array.isArray(texts) || !texts.every(text => typeof text === 'string')) return
        const block = reasoningBlock(index)
        if (block && block.final === undefined) {
          for (const text of texts) block.parts.push(text)
        }
      }
      for (const record of stream) {
        if (record?.type === 'reasoning-chunks') {
          append(record.index, record.texts)
          continue
        }
        if (record?.type !== 'chunk') continue
        const chunk = record.chunk
        switch (chunk?.type) {
          case 'block-start':
            if (chunk.blockType === 'reasoning') reasoningBlock(chunk.index)
            break
          case 'reasoning-delta':
            append(chunk.index, [chunk.text])
            break
          case 'block-end': {
            if (chunk.block?.type !== 'reasoning' || typeof chunk.block.text !== 'string') break
            const block = reasoningBlock(chunk.index)
            if (block && block.final === undefined) block.final = chunk.block.text
            break
          }
          case 'finish':
            finish = chunk.reason?.kind
            break
        }
      }
      if (finish !== 'error' && finish !== 'aborted') return []
      return [...blocks.values()].map(block => block.final ?? block.parts.join('')).filter(text => text.trim() !== '')
    }
    /** Add a display-only row for Antigravity reasoning retained in failed attempts. */
    function registerFailedReasoning(ctx, label) {
      ctx.uiConversation.events.register({
        kind: ROUTE,
        match: { 'request/header': startMatch },
        start: (_context, { event }) => ({ provider: event.data?.header?.config?.provider }),
        update: unchanged,
      })
      ctx.uiConversation.events.register({
        kind: KIND,
        target: 'chat',
        match: { 'assistant/attempt': startMatch },
        start: (_context, { event }, reader) => ({
          blocks: reader.previous(ROUTE)?.state?.provider === PROVIDER ? failedReasoning(event.data?.stream) : [],
        }),
        update: unchanged,
        buildViewNode(context) {
          const blocks = context.state?.blocks
          if (!blocks?.length || !context.start) return null
          return {
            key: context.key,
            kind: KIND,
            id: context.id,
            target: 'chat',
            anchorSeq: context.start.event.seq,
            location: context.start.location,
            visibility: 'visible',
            groupTree: 'process',
            data: { blocks },
          }
        },
      })
      const h = React.createElement
      const FailedReasoning = ({ node, locale }) => h('details', null,
        h('summary', null, label(locale)),
        node.data.blocks.map((text, index) => h('p', {
          key: index,
          style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
        }, text)),
      )
      ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: KIND }, FailedReasoning))
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'antigravity-native: settings copy')
        const form = ctx.configForms.get(configNamespace)
        const t = ctx.locale.bind(namespace)
        ctx.inject(['uiConversation'], scope => registerFailedReasoning(scope, () => t('failedReasoning')))
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: configNamespace,
          order: 60,
          label: () => t('nav'),
          inject: () => ({
            hooks: { settings: form },
            save: (ops, revision) => form.mutate(ops, revision),
            t,
          }),
        }, SettingsSection)), 'antigravity-native: settings page')
      },
    }
  },
})
