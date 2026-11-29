import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Archive,
  BarChart3,
  Cable,
  CheckCircle2,
  Clipboard,
  Database,
  FolderOpen,
  Image as ImageIcon,
  KeyRound,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  Server,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  XCircle
} from 'lucide-react'
import type { AppConfig, DiagnosticsInfo, OpencodeStatus, UsageDbStatus } from '../../../shared/types'
import type { AppearanceConfig, BackgroundConfig, PaletteMode } from '../../../shared/appearance'
import { DEFAULT_APPEARANCE } from '../../../shared/appearance'
import type { SettingsUpdateOptions } from '../../../shared/ipc'
import { APP_VERSION } from '../../../shared/version'
import { useAppStore } from '../store'
import { Badge, Button, Callout, Field, SectionTitle, Stat } from '../components/ui'
import { formatDate, shortPath } from '../lib/format'
import {
  applyAppearance,
  normalizeBackgroundFile,
  releasePreview,
  storedBackgroundUrl,
  type NormalizedBackground
} from '../lib/appearance'

export function SettingsPage(): ReactNode {
  const config = useAppStore((state) => state.config)
  const setConfig = useAppStore((state) => state.setConfig)
  const sources = useAppStore((state) => state.sources)
  const setView = useAppStore((state) => state.setView)
  const notify = useAppStore((state) => state.notify)
  const [form, setForm] = useState<AppConfig | null>(config)
  const [opencode, setOpencode] = useState<OpencodeStatus | null>(null)
  const [apiInfo, setApiInfo] = useState<{ port?: number; url?: string }>({})
  const [saving, setSaving] = useState(false)
  const [installingCli, setInstallingCli] = useState(false)
  const [installingMcp, setInstallingMcp] = useState(false)
  const [diagnostics, setDiagnostics] = useState<DiagnosticsInfo | null>(null)
  const [cliPath, setCliPath] = useState('')
  const [mcpConfigPath, setMcpConfigPath] = useState('')
  const [cleaning, setCleaning] = useState(false)
  const [usageStatus, setUsageStatus] = useState<UsageDbStatus | null>(null)
  const [checkingUsage, setCheckingUsage] = useState(false)
  const [pendingImage, setPendingImage] = useState<NormalizedBackground | null>(null)
  const [choosingImage, setChoosingImage] = useState(false)
  const pendingImageRef = useRef<NormalizedBackground | null>(null)

  useEffect(() => {
    if (config) setForm(config)
  }, [config])

  useEffect(() => {
    if (!form) return
    applyAppearance(form.ui.appearance, pendingImage?.previewUrl ?? null)
  }, [form?.ui.appearance, pendingImage])

  useEffect(() => {
    return () => {
      releasePreview(pendingImageRef.current?.previewUrl)
      pendingImageRef.current = null
      const current = useAppStore.getState().config
      if (current) applyAppearance(current.ui.appearance)
    }
  }, [])

  const refreshStatus = async () => {
    try {
      const [status, info] = await Promise.all([
        window.writ.settings.opencodeStatus(true),
        window.writ.settings.apiInfo()
      ])
      setOpencode(status)
      setApiInfo(info)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  useEffect(() => {
    void refreshStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!form) return null

  const appearance = form.ui.appearance
  const background = appearance.background
  const backgroundUrl = pendingImage?.previewUrl ?? storedBackgroundUrl(appearance)
  const previewStyle: CSSProperties =
    background.kind === 'image' && backgroundUrl
      ? {
          backgroundImage: `url("${backgroundUrl}")`,
          backgroundSize: background.fit === 'tile' ? '220px auto' : background.fit,
          backgroundRepeat: background.fit === 'tile' ? 'repeat' : 'no-repeat',
          backgroundPosition: 'center',
          filter: `blur(${background.blur}px) brightness(${background.brightness}%) saturate(${background.saturation}%)`
        }
      : background.kind === 'gradient'
        ? { backgroundImage: `linear-gradient(135deg, ${background.color}, ${background.color2})` }
        : background.kind === 'solid'
          ? { background: background.color }
          : {
              background:
                'radial-gradient(circle at 12% -10%, rgb(var(--accent-rgb) / 0.16), transparent 22rem), radial-gradient(circle at 86% 0%, rgb(var(--secondary-rgb) / 0.14), transparent 20rem), var(--bg)'
            }
  const shade = Math.max(0, Math.min(90, background.dim)) / 100

  const save = async () => {
    setSaving(true)
    try {
      const options: SettingsUpdateOptions = {}
      if (pendingImageRef.current && form.ui.appearance.background.kind === 'image') {
        options.image = {
          bytes: pendingImageRef.current.bytes,
          width: pendingImageRef.current.width,
          height: pendingImageRef.current.height
        }
      } else if (
        form.ui.appearance.background.kind === 'none' ||
        (form.ui.appearance.background.kind !== 'image' && form.ui.appearance.background.image)
      ) {
        options.clearImage = true
      }
      const next = await window.writ.settings.update(form, options)
      const usageChanged = config ? config.usage.enabled !== next.usage.enabled : false
      setConfig(next)
      setForm(next)
      applyAppearance(next.ui.appearance)
      releasePreview(pendingImageRef.current?.previewUrl)
      pendingImageRef.current = null
      setPendingImage(null)
      if (usageChanged) {
        if (next.usage.enabled) void useAppStore.getState().refreshUsage(true)
        else useAppStore.getState().clearUsage()
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
      await refreshStatus()
      notify('设置已保存', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const updateAppearance = (updater: (appearance: AppearanceConfig) => AppearanceConfig) => {
    setForm((current) =>
      current
        ? {
            ...current,
            ui: {
              ...current.ui,
              appearance: updater(current.ui.appearance)
            }
          }
        : current
    )
  }

  const replacePendingImage = (next: NormalizedBackground | null) => {
    releasePreview(pendingImageRef.current?.previewUrl)
    pendingImageRef.current = next
    setPendingImage(next)
  }

  const chooseBackground = async () => {
    setChoosingImage(true)
    try {
      const chosen = await window.writ.appearance.chooseImage()
      if (!chosen) return
      const normalized = await normalizeBackgroundFile(chosen)
      replacePendingImage(normalized)
      updateAppearance((appearance) => ({
        ...appearance,
        background: { ...appearance.background, kind: 'image' },
        palette: {
          ...appearance.palette,
          mode: appearance.palette.mode === 'classic' ? 'auto' : appearance.palette.mode,
          seed: normalized.seed ?? appearance.palette.seed
        }
      }))
      if (!normalized.seed) {
        notify('这张图接近灰度，已保留当前强调色', 'warning')
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setChoosingImage(false)
    }
  }

  const removeBackground = () => {
    replacePendingImage(null)
    updateAppearance((appearance) => ({
      ...appearance,
      background: { ...appearance.background, kind: 'none', image: '', hash: '' }
    }))
  }

  const setBackgroundKind = (kind: BackgroundConfig['kind']) => {
    if (kind !== 'image') replacePendingImage(null)
    updateAppearance((appearance) => ({
      ...appearance,
      background: { ...appearance.background, kind },
      palette:
        (kind === 'solid' || kind === 'gradient') && appearance.palette.mode === 'auto'
          ? { ...appearance.palette, seed: appearance.background.color }
          : appearance.palette
    }))
  }

  const setBackgroundValue = <K extends keyof BackgroundConfig>(key: K, value: BackgroundConfig[K]) => {
    updateAppearance((appearance) => ({
      ...appearance,
      background: { ...appearance.background, [key]: value },
      palette:
        key === 'color' &&
        appearance.background.kind !== 'image' &&
        appearance.palette.mode === 'auto' &&
        typeof value === 'string'
          ? { ...appearance.palette, seed: value }
          : appearance.palette
    }))
  }

  const setPaletteMode = (mode: PaletteMode) => {
    updateAppearance((appearance) => ({
      ...appearance,
      palette: {
        ...appearance.palette,
        mode,
        seed:
          mode === 'auto'
            ? (pendingImageRef.current?.seed ??
              (appearance.background.kind === 'solid' || appearance.background.kind === 'gradient'
                ? appearance.background.color
                : appearance.palette.seed || DEFAULT_APPEARANCE.palette.seed))
            : appearance.palette.seed || DEFAULT_APPEARANCE.palette.seed
      }
    }))
  }

  const useSeedFromBackground = () => {
    const seed = pendingImageRef.current?.seed
    if (!seed) {
      notify('当前背景没有可用的主题色，请手动选择', 'warning')
      return
    }
    updateAppearance((appearance) => ({
      ...appearance,
      palette: { ...appearance.palette, mode: 'auto', seed }
    }))
  }

  const applyPreset = (preset: 'immersive' | 'balanced' | 'clear') => {
    const values =
      preset === 'immersive'
        ? { blur: 26, dim: 38, brightness: 88, saturation: 112 }
        : preset === 'balanced'
          ? { blur: 12, dim: 55, brightness: 96, saturation: 106 }
          : { blur: 0, dim: 72, brightness: 100, saturation: 100 }
    updateAppearance((appearance) => ({
      ...appearance,
      background: { ...appearance.background, ...values }
    }))
  }

  const resetAppearance = () => {
    replacePendingImage(null)
    updateAppearance(() => ({
      background: { ...DEFAULT_APPEARANCE.background },
      palette: { ...DEFAULT_APPEARANCE.palette }
    }))
  }

  const rotateToken = async () => {
    if (!window.confirm('轮换 API token？已保存旧 token 的客户端会立即失效。')) return
    try {
      const next = await window.writ.settings.rotateToken()
      setConfig(next)
      setForm(next)
      await new Promise((resolve) => setTimeout(resolve, 250))
      await refreshStatus()
      notify('API token 已轮换', 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const installCli = async () => {
    setInstallingCli(true)
    try {
      const result = await window.writ.settings.installCli()
      setCliPath(result.path)
      notify(`CLI 已安装：${result.path}`, 'success')
      await refreshStatus()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setInstallingCli(false)
    }
  }

  const installMcp = async () => {
    setInstallingMcp(true)
    try {
      const result = await window.writ.settings.installMcp()
      setMcpConfigPath(result.configPath)
      setCliPath((current) => current || result.command.replace(/\s+mcp$/, '').replaceAll('"', ''))
      notify('已写入 OpenCode 全局 MCP 配置', 'success')
      await refreshStatus()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setInstallingMcp(false)
    }
  }

  const loadDiagnostics = async () => {
    try {
      setDiagnostics(await window.writ.settings.diagnostics())
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  const cleanup = async () => {
    setCleaning(true)
    try {
      const result = await window.writ.settings.cleanupBackups()
      notify(`已清理 ${result.removed} 个过期备份目录`, 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setCleaning(false)
    }
  }

  const checkUsage = async () => {
    setCheckingUsage(true)
    try {
      setUsageStatus(await window.writ.usage.status())
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setCheckingUsage(false)
    }
  }

  const copy = async (text: string, label: string) => {
    await window.writ.app.copyText(text)
    notify(`${label}已复制`, 'success')
  }

  const mcpCommand = cliPath ? `["${cliPath}", "mcp"]` : '["<羽书 CLI 路径>", "mcp"]'
  const mcpSnippet = `{
  "mcp": {
    "servers": {
      "writ": {
        "type": "local",
        "command": ${mcpCommand},
        "codemode": false
      }
    }
  }
}`

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <div className="page-eyebrow">System</div>
          <h1 className="page-title">设置</h1>
          <p className="page-subtitle">
            OpenCode 联动、本地 API、CLI/MCP、扫描源和备份。所有配置修改都会保留现有注释和无关字段。
          </p>
        </div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => void refreshStatus()}>
            <RefreshCw /> 刷新状态
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            保存设置
          </Button>
        </div>
      </div>

      <div className="panel appearance-panel">
        <div className="panel-header">
          <div>
            <div className="panel-title">外观</div>
            <div className="panel-subtitle">自定义背景，主题色可以从背景图片自动提取</div>
          </div>
          <Palette size={17} className="text-[var(--accent)]" />
        </div>
        <div className="panel-body appearance-layout">
          <div className="appearance-preview">
            <div className="appearance-preview-media" style={previewStyle} />
            <div
              className="appearance-preview-shade"
              style={{
                background: `linear-gradient(180deg, rgb(0 0 0 / ${shade * 0.7}), rgb(0 0 0 / ${shade}))`
              }}
            />
            <div className="appearance-preview-copy">
              <div className="appearance-preview-title">羽书</div>
              <div className="appearance-preview-subtitle">
                {background.kind === 'image'
                  ? '背景图片预览'
                  : background.kind === 'gradient'
                    ? '渐变背景预览'
                    : background.kind === 'solid'
                      ? '纯色背景预览'
                      : '经典主题预览'}
              </div>
            </div>
          </div>

          <div className="appearance-controls">
            <div className="field">
              <span className="field-label">背景来源</span>
              <div className="chip-row">
                {(
                  [
                    ['none', '无'],
                    ['solid', '纯色'],
                    ['gradient', '渐变'],
                    ['image', '图片']
                  ] as const
                ).map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    className={`chip ${background.kind === kind ? 'active' : ''}`}
                    onClick={() => setBackgroundKind(kind)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {background.kind === 'solid' ? (
              <div className="form-grid">
                <ColorField
                  label="背景色"
                  value={background.color}
                  onChange={(value) => setBackgroundValue('color', value)}
                />
              </div>
            ) : null}

            {background.kind === 'gradient' ? (
              <div className="form-grid">
                <ColorField
                  label="起始色"
                  value={background.color}
                  onChange={(value) => setBackgroundValue('color', value)}
                />
                <ColorField
                  label="结束色"
                  value={background.color2}
                  onChange={(value) => setBackgroundValue('color2', value)}
                />
              </div>
            ) : null}

            {background.kind === 'image' ? (
              <>
                <div className="actions-row">
                  <Button
                    size="sm"
                    variant="primary"
                    loading={choosingImage}
                    onClick={() => void chooseBackground()}
                  >
                    <ImageIcon /> {pendingImage || background.image ? '更换图片' : '选择图片'}
                  </Button>
                  {pendingImage || background.image ? (
                    <Button size="sm" variant="ghost" onClick={removeBackground}>
                      <Trash2 /> 移除
                    </Button>
                  ) : null}
                  <span className="text-[11px] text-[var(--muted-2)]">
                    {pendingImage
                      ? `${pendingImage.width}×${pendingImage.height} · ${Math.round(pendingImage.bytes.length / 1024)} KB`
                      : background.image
                        ? '已保存到数据目录'
                        : 'PNG / JPEG / WebP / AVIF'}
                  </span>
                </div>

                <div className="form-grid">
                  <Field label="适配方式">
                    <select
                      className="select"
                      value={background.fit}
                      onChange={(event) =>
                        setBackgroundValue('fit', event.target.value as BackgroundConfig['fit'])
                      }
                    >
                      <option value="cover">填充（推荐）</option>
                      <option value="contain">完整显示</option>
                      <option value="tile">平铺</option>
                    </select>
                  </Field>
                  <Field label="快捷预设">
                    <div className="chip-row">
                      <button type="button" className="chip" onClick={() => applyPreset('immersive')}>
                        沉浸
                      </button>
                      <button type="button" className="chip" onClick={() => applyPreset('balanced')}>
                        均衡
                      </button>
                      <button type="button" className="chip" onClick={() => applyPreset('clear')}>
                        清晰
                      </button>
                    </div>
                  </Field>
                </div>

                <div className="form-grid">
                  <RangeField
                    label="模糊"
                    value={background.blur}
                    min={0}
                    max={40}
                    suffix="px"
                    onChange={(value) => setBackgroundValue('blur', value)}
                  />
                  <RangeField
                    label="遮罩"
                    value={background.dim}
                    min={0}
                    max={90}
                    suffix="%"
                    onChange={(value) => setBackgroundValue('dim', value)}
                  />
                  <RangeField
                    label="亮度"
                    value={background.brightness}
                    min={40}
                    max={140}
                    suffix="%"
                    onChange={(value) => setBackgroundValue('brightness', value)}
                  />
                  <RangeField
                    label="饱和度"
                    value={background.saturation}
                    min={0}
                    max={180}
                    suffix="%"
                    onChange={(value) => setBackgroundValue('saturation', value)}
                  />
                </div>
              </>
            ) : null}

            <div className="divider" />

            <div className="field">
              <span className="field-label">主题色</span>
              <div className="chip-row">
                {(
                  [
                    ['auto', '跟随背景'],
                    ['classic', '经典青色'],
                    ['manual', '手动']
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className={`chip ${appearance.palette.mode === mode ? 'active' : ''}`}
                    onClick={() => setPaletteMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {appearance.palette.mode !== 'classic' ? (
              <div className="actions-row">
                <ColorField
                  label="种子色"
                  value={appearance.palette.seed}
                  onChange={(value) =>
                    updateAppearance((current) => ({
                      ...current,
                      palette: { ...current.palette, mode: 'manual', seed: value }
                    }))
                  }
                />
                {pendingImage?.seed ? (
                  <Button size="sm" variant="ghost" onClick={useSeedFromBackground}>
                    <Sparkles /> 从背景重取
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="theme-swatches">
              {(
                [
                  ['强调色', 'var(--accent)'],
                  ['次级色', 'var(--secondary)'],
                  ['背景', 'var(--bg)'],
                  ['面板', 'var(--panel-strong)'],
                  ['正文', 'var(--text)']
                ] as const
              ).map(([label, color]) => (
                <div className="theme-swatch" key={label}>
                  <span className="theme-swatch-color" style={{ background: color }} />
                  <span>{label}</span>
                </div>
              ))}
            </div>

            <div className="actions-row">
              <Button size="sm" variant="ghost" onClick={resetAppearance}>
                <RotateCcw /> 恢复默认外观
              </Button>
              <span className="text-[11px] text-[var(--muted-2)]">
                修改会即时预览，点击“保存设置”后写入配置。
              </span>
            </div>

            <Callout tone="info">
              背景图片会复制到羽书数据目录并转为 WebP；主题色只在本机计算，不上传任何数据。
            </Callout>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">OpenCode</div>
              <div className="panel-subtitle">版本、后台服务与可执行文件</div>
            </div>
            <Plug size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <div className="stat-grid">
              <Stat
                label="状态"
                value={
                  opencode?.installed ? (
                    <span className="flex items-center gap-1.5 text-[var(--green)]">
                      <CheckCircle2 size={14} /> 已安装
                    </span>
                  ) : (
                    <span className="flex items-center gap-1.5 text-[var(--red)]">
                      <XCircle size={14} /> 未找到
                    </span>
                  )
                }
                small
              />
              <Stat label="版本" value={opencode?.version ?? '—'} small />
              <Stat
                label="后台服务"
                value={opencode?.serviceRunning ? '运行中' : '未运行'}
                small
              />
            </div>
            <div className="text-[11px] text-[var(--muted)]">
              <div className="mono break-all">{opencode?.binPath ?? '未定位到 opencode'}</div>
              {opencode?.serviceUrl ? <div className="mono mt-1 break-all">{opencode.serviceUrl}</div> : null}
              {opencode?.error ? <div className="mt-1 text-[var(--red)]">{opencode.error}</div> : null}
            </div>
            <div className="actions-row">
              <Button size="sm" variant="ghost" loading={installingCli} onClick={() => void installCli()}>
                <Terminal /> 安装 CLI
              </Button>
              <Button size="sm" variant="ghost" loading={installingMcp} onClick={() => void installMcp()}>
                <Plug /> 安装 MCP 到 OpenCode
              </Button>
            </div>
            {cliPath ? (
              <div className="text-[11px] text-[var(--muted)]">
                CLI：<span className="mono">{cliPath}</span>
                <Button size="sm" variant="ghost" className="ml-2" onClick={() => void copy(cliPath, 'CLI 路径')}>
                  <Clipboard /> 复制
                </Button>
              </div>
            ) : null}
            {mcpConfigPath ? (
              <div className="text-[11px] text-[var(--muted)]">
                MCP 配置：<span className="mono">{mcpConfigPath}</span>
              </div>
            ) : null}
            <Callout tone="info">
              MCP 让 OpenCode 直接调用羽书的工具；CLI 让模型在终端里执行 <span className="mono">writ ...</span>。
              两者都共用同一个 core，和应用是否打开无关。
            </Callout>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">本地 API</div>
              <div className="panel-subtitle">只绑定 127.0.0.1，需要 Bearer token</div>
            </div>
            <Server size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">启用 API</span>
                <span className="block text-[11px] text-[var(--muted-2)]">给脚本、其他客户端或远程工具使用</span>
              </span>
              <input
                type="checkbox"
                checked={form.api.enabled}
                onChange={(event) => setForm({ ...form, api: { ...form.api, enabled: event.target.checked } })}
              />
            </label>
            <div className="form-grid">
              <Field label="端口">
                <input
                  className="input mono"
                  type="number"
                  min={1024}
                  max={65535}
                  value={form.api.port}
                  onChange={(event) =>
                    setForm({ ...form, api: { ...form.api, port: Number(event.target.value) || 47831 } })
                  }
                />
              </Field>
              <Field label="实际监听">
                <div className="input mono flex items-center">{apiInfo.url ?? '启动后显示'}</div>
              </Field>
            </div>
            <Field label="Token" hint="复制给需要的客户端；不要在不可信页面里暴露">
              <div className="flex gap-2">
                <input className="input mono" readOnly value={form.api.token} type="password" />
                <Button size="sm" variant="ghost" onClick={() => void copy(form.api.token, 'Token')}>
                  <Clipboard />
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void rotateToken()}>
                  <KeyRound /> 轮换
                </Button>
              </div>
            </Field>
            <div className="actions-row">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => window.writ.app.openExternal(`${apiInfo.url ?? `http://127.0.0.1:${form.api.port}`}/openapi.json`)}
              >
                打开 API 文档
              </Button>
              <Badge tone="slate">GET /health 无需 token</Badge>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">技能激活默认值</div>
              <div className="panel-subtitle">新建项目或未单独设置时使用</div>
            </div>
            <Settings2 size={17} className="text-[var(--violet)]" />
          </div>
          <div className="panel-body flex flex-col gap-2">
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">默认允许内置技能</span>
                <span className="block text-[11px] text-[var(--muted-2)]">opencode / report / browser</span>
              </span>
              <input
                type="checkbox"
                checked={form.activation.includeBuiltins}
                onChange={(event) =>
                  setForm({
                    ...form,
                    activation: { ...form.activation, includeBuiltins: event.target.checked }
                  })
                }
              />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">新项目默认同步</span>
                <span className="block text-[11px] text-[var(--muted-2)]">写入项目 OpenCode policies</span>
              </span>
              <input
                type="checkbox"
                checked={form.activation.syncEnabled}
                onChange={(event) =>
                  setForm({
                    ...form,
                    activation: { ...form.activation, syncEnabled: event.target.checked }
                  })
                }
              />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">默认注入项目介绍</span>
                <span className="block text-[11px] text-[var(--muted-2)]">.writ/PROJECT.md</span>
              </span>
              <input
                type="checkbox"
                checked={form.activation.injectIntro}
                onChange={(event) =>
                  setForm({
                    ...form,
                    activation: { ...form.activation, injectIntro: event.target.checked }
                  })
                }
              />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2">
              <span>
                <span className="block text-[12px] font-semibold">严格模式</span>
                <span className="block text-[11px] text-[var(--muted-2)]">默认 deny 全部，再 allow 已激活</span>
              </span>
              <input
                type="checkbox"
                checked={form.activation.strict}
                onChange={(event) =>
                  setForm({ ...form, activation: { ...form.activation, strict: event.target.checked } })
                }
              />
            </label>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">扫描源</div>
              <div className="panel-subtitle">OpenCode 默认目录与 opencode.json(c) 里的 skills</div>
            </div>
            <Cable size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body row-list">
            {sources.map((source) => (
              <div key={source.id} className="row-card">
                <div className="grow">
                  <div className="title">{source.label}</div>
                  <div className="sub mono">{shortPath(source.path)}</div>
                </div>
                <Badge tone={source.writable ? 'green' : 'slate'}>{source.writable ? '可写' : '只读'}</Badge>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">数据与备份</div>
              <div className="panel-subtitle">备份保留 {form.backups.retentionDays} 天</div>
            </div>
            <Database size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <div className="text-[11px] text-[var(--muted)]">
              <div>配置目录</div>
              <div className="mono mt-1 break-all">{diagnostics?.dataDir ?? '—'}</div>
            </div>
            <div className="form-grid">
              <Field label="备份保留天数">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={365}
                  value={form.backups.retentionDays}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      backups: { ...form.backups, retentionDays: Number(event.target.value) || 14 }
                    })
                  }
                />
              </Field>
              <Field label="每个文件最大版本数">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={200}
                  value={form.backups.maxVersionsPerFile}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      backups: { ...form.backups, maxVersionsPerFile: Number(event.target.value) || 30 }
                    })
                  }
                />
              </Field>
            </div>
            <div className="actions-row">
              <Button size="sm" variant="ghost" onClick={() => void window.writ.app.openDataDir()}>
                <FolderOpen /> 打开数据目录
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setView({ name: 'data' })}>
                <Archive /> 管理技能备份
              </Button>
              <Button size="sm" variant="ghost" loading={cleaning} onClick={() => void cleanup()}>
                <Trash2 /> 清理过期备份
              </Button>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">用量统计</div>
              <div className="panel-subtitle">只读 OpenCode 会话数据库，不修改技能文件</div>
            </div>
            <BarChart3 size={17} className="text-[var(--accent)]" />
          </div>
          <div className="panel-body flex flex-col gap-3">
            <label className="flex items-start gap-2 text-[12px]">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={form.usage.enabled}
                onChange={(event) =>
                  setForm({ ...form, usage: { ...form.usage, enabled: event.target.checked } })
                }
              />
              <span>
                允许读取 OpenCode 会话数据库
                <span className="mt-0.5 block text-[11px] text-[var(--muted-2)]">
                  只读取技能 ID、文件路径、时间和项目；不读取提示词正文，不上传。
                </span>
              </span>
            </label>
            <div className="actions-row">
              <Button size="sm" variant="ghost" loading={checkingUsage} onClick={() => void checkUsage()}>
                <RefreshCw /> 检查数据源
              </Button>
              {usageStatus?.available ? (
                <Button size="sm" variant="ghost" onClick={() => void window.writ.usage.openDataDir()}>
                  <FolderOpen /> 打开 OpenCode 数据目录
                </Button>
              ) : null}
            </div>
            {usageStatus ? (
              <div className="text-[11px] text-[var(--muted)]">
                {usageStatus.available ? (
                  <>
                    <div>
                      状态：<span className="text-[var(--green)]">可用</span> · 已记录 {usageStatus.events} 次调用 · {usageStatus.fileTouches} 次文件访问
                    </div>
                    <div className="mono mt-1 break-all">{usageStatus.sourcePath}</div>
                    <div className="mt-1">扫描于 {formatDate(usageStatus.lastScanAt)}</div>
                  </>
                ) : (
                  <div className="text-[var(--amber)]">{usageStatus.message ?? '尚未建立用量索引'}</div>
                )}
              </div>
            ) : null}
          </div>
        </div>

        <div className="panel xl:col-span-2">
          <div className="panel-header">
            <div>
              <div className="panel-title">MCP 配置片段</div>
              <div className="panel-subtitle">如果不想让应用自动改全局配置，可以手动粘贴</div>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void copy(mcpSnippet, 'MCP 配置')}>
              <Clipboard /> 复制
            </Button>
          </div>
          <div className="panel-body">
            <pre className="mono overflow-auto rounded-xl border border-[var(--border)] bg-[var(--code-bg)] p-4 text-[11px] leading-relaxed text-[var(--text-soft)]">
              {mcpSnippet}
            </pre>
          </div>
        </div>

        <div className="panel xl:col-span-2">
          <div className="panel-header">
            <div>
              <div className="panel-title">诊断</div>
              <div className="panel-subtitle">版本、路径、OpenCode 状态和最近错误</div>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => void loadDiagnostics()}>
                运行诊断
              </Button>
              {diagnostics ? (
                <Button size="sm" variant="ghost" onClick={() => void copy(JSON.stringify(diagnostics, null, 2), '诊断信息')}>
                  <Clipboard /> 复制
                </Button>
              ) : null}
            </div>
          </div>
          <div className="panel-body">
            {diagnostics ? (
              <>
                <div className="stat-grid mb-3">
                  <Stat label="应用版本" value={diagnostics.appVersion} small />
                  <Stat label="Node" value={diagnostics.node} small />
                  <Stat label="平台" value={`${diagnostics.platform} / ${diagnostics.arch}`} small />
                  <Stat label="OpenCode" value={diagnostics.opencode.version ?? '—'} small />
                </div>
                <pre className="mono max-h-[360px] overflow-auto rounded-xl border border-[var(--border)] bg-[var(--code-bg)] p-4 text-[11px] text-[var(--text-soft)]">
                  {JSON.stringify(diagnostics, null, 2)}
                </pre>
              </>
            ) : (
              <div className="text-[12px] text-[var(--muted)]">点击“运行诊断”查看环境信息。</div>
            )}
          </div>
        </div>
      </div>

      <div className="mt-6 flex items-center justify-between gap-4 text-[11px] text-[var(--muted-2)]">
        <span>羽书 {APP_VERSION} · 本地优先 · 无遥测</span>
        <span>Electron + React + TypeScript</span>
      </div>
    </div>
  )
}

function RangeField({
  label,
  value,
  min,
  max,
  suffix,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  suffix?: string
  onChange: (value: number) => void
}): ReactNode {
  return (
    <label className="field">
      <span className="field-label flex items-center justify-between gap-2">
        <span>{label}</span>
        <span className="mono text-[var(--muted-2)]">
          {value}
          {suffix}
        </span>
      </span>
      <input
        className="range"
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  )
}

function ColorField({
  label,
  value,
  onChange
}: {
  label: string
  value: string
  onChange: (value: string) => void
}): ReactNode {
  return (
    <label className="field color-field">
      <span className="field-label">{label}</span>
      <span className="color-input-row">
        <input
          className="color-input"
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className="mono">{value}</span>
      </span>
    </label>
  )
}
