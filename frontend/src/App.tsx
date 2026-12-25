import { useCallback, useEffect, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { AlertTriangle, CircleCheck, CircleOff, CircleX, Clock, Database, ImageIcon, Info, ListChecks, LoaderCircle, Monitor, Moon, PlugZap, Sun } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LocaleSwitcher } from '@/components/ui/locale-switcher'
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { api, AboutInfo, ImmichStatus, ModelInfo } from './api/client'
import GeneratePage from './pages/GeneratePage'
import ModelsPage from './pages/ModelsPage'
import JobsPage from './pages/JobsPage'
import ApiPage from './pages/ApiPage'
import CompareView from './components/compare/CompareView'
import { closeCompare, initCompareFromHash } from './lib/compare/compareStore'
import { messages, useLanguage } from './i18n'
import appIcon from './assets/icon.png'
import { useTheme } from './hooks/useTheme'

type Tab = 'generate' | 'models' | 'jobs' | 'api'
const SIDEBAR_WIDTH_STORAGE_KEY = 'image-studio.sidebar-width'
const SIDEBAR_WIDTH_DEFAULT = 208
const SIDEBAR_WIDTH_MIN = 176
const SIDEBAR_WIDTH_MAX = 360

function clampSidebarWidth(value: number) {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)))
}

function readSidebarWidth() {
  try {
    const value = Number(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY))
    if (Number.isFinite(value) && value > 0) return clampSidebarWidth(value)
  } catch {
    // 禁用 localStorage 时用默认宽度
  }
  return SIDEBAR_WIDTH_DEFAULT
}

const tabs: { key: Tab; icon: typeof ImageIcon; labelKey: 'generate' | 'models' | 'jobs' | 'api' }[] = [
  { key: 'generate', icon: ImageIcon, labelKey: 'generate' },
  { key: 'models', icon: Database, labelKey: 'models' },
  { key: 'jobs', icon: ListChecks, labelKey: 'jobs' },
  { key: 'api', icon: PlugZap, labelKey: 'api' },
]

export default function App() {
  const [tab, setTab] = useState<Tab>('generate')
  const [models, setModels] = useState<ModelInfo[]>([])
  // 模型列表加载失败单独记（与整页服务错误分开）：模型名/能力判定要降级，且给重试
  const [modelsError, setModelsError] = useState('')
  const [about, setAbout] = useState<AboutInfo | null>(null)
  const [error, setError] = useState('')
  const { locale } = useLanguage()
  const t = messages[locale]
  const [aboutOpen, setAboutOpen] = useState(false)
  // AI 相册（Immich）连通性：null = 检查中；独立于 refresh()（后者被下载轮询每 2s 调一次，
  // 不能把 immich ping 也带成 2s 一次）
  const [immich, setImmich] = useState<ImmichStatus | null>(null)
  const { theme, cycleTheme } = useTheme()
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth)
  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
    } catch {
      // 无法持久化时仅本次会话生效
    }
  }, [sidebarWidth])
  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const onMove = (moveEvent: PointerEvent) => setSidebarWidth(clampSidebarWidth(startWidth + moveEvent.clientX - startX))
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
  }
  const refresh = useCallback(async () => {
    let nextError = ''
    try {
      setModels(await api.listModels())
      setModelsError('')
    } catch (e: any) {
      // 不把裸状态码当数据渲染：主文案走 i18n，状态码只作技术细节
      setModelsError(e?.status ? `HTTP ${e.status}` : (e?.message || ''))
    }

    try {
      setAbout(await api.about())
    } catch (e: any) {
      nextError = nextError || e.message || t.serviceUnavailable
    }

    if (nextError) {
      setError(nextError)
    } else {
      setError('')
    }
  }, [t.serviceUnavailable])

  useEffect(() => {
    refresh()
  }, [refresh])

  // 对比视图的 hash 还原（#compare?left=…&right=…&mode=…）：刷新/分享后直接可看；
  // 浏览器后退把 hash 去掉时关闭弹层，避免"地址栏已无对比但窗口还在"。
  useEffect(() => {
    initCompareFromHash()
    const onPopState = () => {
      if (!window.location.hash.startsWith('#compare')) closeCompare()
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    if (!models.some(model => model.status === 'downloading')) return
    const timer = window.setInterval(() => refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [models, refresh])

  // 连通性状态：挂载时查一次，窗口重新聚焦时复查（首传开通后回来即可见 connected）；
  // 失败落终态而非保持 null，避免与"检查中"不可区分的永久旋转
  useEffect(() => {
    const load = () => api.immichStatus().then(setImmich)
      .catch(() => setImmich({ state: 'unreachable', detail: t.immichStatusUnavailable }))
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [t])

  const visibleModels = models.flatMap(model => [...(model.variants || []), model])

  // AI 相册状态指示：一张表查 label/颜色/形状（形状即状态：钩/钟/叉/圈，颜色作强化）；
  // 文字全在 hover Tooltip 与 aria-label
  const immichStates: Record<string, { label: string; tone: string; Icon: typeof CircleCheck }> = {
    '': { label: t.immichStateChecking, tone: 'text-muted-foreground', Icon: LoaderCircle },
    connected: { label: t.immichStateConnected, tone: 'text-green-600 dark:text-green-400', Icon: CircleCheck },
    pending: { label: t.immichStatePending, tone: 'text-orange-600 dark:text-orange-400', Icon: Clock },
    unreachable: { label: t.immichStateUnreachable, tone: 'text-red-600 dark:text-red-400', Icon: CircleX },
    error: { label: t.immichStateError, tone: 'text-red-600 dark:text-red-400', Icon: CircleX },
    disabled: { label: t.immichStateDisabled, tone: 'text-muted-foreground', Icon: CircleOff },
  }
  const immichState = immich?.state ?? ''
  const { label: immichLabel, tone: immichTone, Icon: ImmichIcon } = immichStates[immichState] ?? immichStates['']
  const readyCount = visibleModels.filter(model => model.status === 'ready').length

  const navItems = tabs.map(({ key, icon: Icon, labelKey }) => (
    <SidebarMenuItem key={key}>
      <SidebarMenuButton
        isActive={tab === key}
        tooltip={t[labelKey]}
        onClick={() => setTab(key)}
        className="h-8 font-medium data-[active=true]:bg-accent data-[active=true]:text-primary hover:data-[active=true]:bg-accent hover:data-[active=true]:text-primary"
      >
        <Icon size={16} />
        <span>{t[labelKey]}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  ))
  const brand = (
    <div className="flex min-w-0 items-center gap-2">
      <img className="block size-9 shrink-0 rounded-[10px] object-cover shadow-[0_8px_20px_rgba(8,60,80,0.14)] group-data-[collapsible=icon]:size-8!" src={appIcon} alt="" />
      <div className="min-w-0 group-data-[collapsible=icon]:hidden">
        <h1 className="truncate text-base font-bold leading-tight">Image Studio</h1>
        <p className="mt-0.5 truncate text-xs text-muted-foreground" title={t.appSubtitle}>{t.appSubtitle}</p>
      </div>
    </div>
  )

  const themeIcon = theme === 'light' ? <Sun size={15} /> : theme === 'dark' ? <Moon size={15} /> : <Monitor size={15} />
  const themeLabel = theme === 'light' ? t.themeLight : theme === 'dark' ? t.themeDark : t.themeAuto
  const sidebarUtilities = (
    <div className="flex flex-wrap items-center gap-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:items-center">
      <SidebarTrigger className="size-8 shrink-0 text-muted-foreground" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={() => setAboutOpen(true)} aria-label={t.about}><Info /></Button>
        </TooltipTrigger>
        <TooltipContent>{t.about}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={cycleTheme} aria-label={themeLabel}>{themeIcon}</Button>
        </TooltipTrigger>
        <TooltipContent>{themeLabel}</TooltipContent>
      </Tooltip>
      <LocaleSwitcher />
    </div>
  )

  return (
    <TooltipProvider delayDuration={200}>
    <SidebarProvider className="h-svh overflow-hidden" style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
      <Sidebar collapsible="icon" variant="inset">
          <SidebarHeader className="px-1.5 py-1.5">
            {brand}
          </SidebarHeader>
          <SidebarContent className="px-2">
            <SidebarMenu className="gap-1 group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:w-8">{navItems}</SidebarMenu>
          </SidebarContent>
          <SidebarFooter className="p-1.5">
            {sidebarUtilities}
          </SidebarFooter>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t.sidebarResize}
            title={t.sidebarResize}
            onPointerDown={startSidebarResize}
            className="absolute inset-y-0 right-0 z-20 hidden w-2 cursor-col-resize touch-none hover:bg-primary/30 group-data-[collapsible=icon]:hidden sm:block"
          />
      </Sidebar>
      <SidebarInset className="min-h-0 overflow-hidden border md:peer-data-[variant=inset]:rounded-lg">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b bg-card px-3 md:hidden">
          <SidebarTrigger className="-ml-1 size-8 shrink-0" />
          <span className="truncate text-sm font-semibold">Image Studio</span>
        </header>
      {modelsError && (
        <div className="shrink-0 px-3 pt-3 md:px-6">
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-semibold">{t.modelsLoadFailed}</span>
              <span>{t.modelsLoadFailedDetail}</span>
              {modelsError && <code className="font-mono text-[10px] opacity-80">{modelsError}</code>}
              <Button size="xs" variant="outline" className="ml-auto" onClick={refresh}>{t.retry}</Button>
            </AlertDescription>
          </Alert>
        </div>
      )}
      {error && (
        <div className="shrink-0 px-3 pt-3 md:px-6">
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      {tab === 'generate' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <GeneratePage models={models} modelsError={modelsError} onRefresh={refresh} onOpenModels={() => setTab('models')} t={t} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="p-3 pb-6 md:p-4">
            {tab === 'models' && <ModelsPage models={models} onRefresh={refresh} t={t} />}
            {tab === 'jobs' && <JobsPage t={t} />}
            {tab === 'api' && <ApiPage models={models} t={t} />}
          </div>
        </div>
      )}
      </SidebarInset>
    </SidebarProvider>
      <Dialog open={aboutOpen} onOpenChange={setAboutOpen}>
        <DialogContent className="w-[min(520px,calc(100%-2rem))] gap-0 overflow-hidden p-5 sm:max-w-[520px]">
          <DialogHeader className="flex-row items-center gap-3">
            <img src={appIcon} alt="" className="size-11 rounded-[10px]" />
            <div className="min-w-0">
              <DialogTitle className="text-lg">{t.aboutTitle}</DialogTitle>
              <p className="mt-1 text-xs text-muted-foreground">{t.appSubtitle}</p>
            </div>
          </DialogHeader>
          <dl className="mt-5 grid min-w-0 grid-cols-1 gap-2.5">
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.vosAppVersion}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{about?.app_version || window.__APP_VERSION__ || t.unavailable}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.frontendImage}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{window.__FRONTEND_IMAGE__ || t.unavailable}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.backendImage}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{window.__BACKEND_IMAGE__ || t.unavailable}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.deploymentProfile}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{about?.profile || t.unavailable}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.readyModels}</dt>
              <dd className="mt-1 font-mono text-xs">{readyCount}/{visibleModels.length || 1}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.sdCliPath}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{about?.sd_cpp_bin || t.unavailable}</dd>
            </div>
            <div className="min-w-0 rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-xs font-bold text-muted-foreground">{t.immichChipName}</dt>
              <dd className="mt-1 flex min-w-0 items-center gap-1.5 text-xs">
                <ImmichIcon size={14} className={`shrink-0 ${immichTone} ${immich ? '' : 'animate-spin'}`} />
                <span className="shrink-0">{immichLabel}</span>
                {immich?.detail && <span className="min-w-0 flex-1 truncate text-muted-foreground" title={immich.detail}>{immich.detail}</span>}
              </dd>
            </div>
          </dl>
        </DialogContent>
      </Dialog>
      <Toaster />
      <CompareView models={models} modelsError={modelsError} onRetryModels={refresh} onGoGenerate={() => setTab('generate')} t={t} />
    </TooltipProvider>
  )
}
