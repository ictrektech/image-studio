import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CircleCheck, CircleOff, CircleX, Clock, Cpu, Database, ImageIcon, Info, ListChecks, LoaderCircle, Monitor, Moon, PlugZap, Sun } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LocaleSwitcher } from '@/components/ui/locale-switcher'
import { Toaster } from '@/components/ui/sonner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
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
  const immichChip = (
    <Badge
      variant="outline"
      role="img"
      aria-label={`${t.immichChipName} · ${immichLabel}`}
      tabIndex={0}
      className="h-[34px] gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"
    >
      <ImmichIcon size={16} className={`${immichTone} ${immich ? '' : 'animate-spin'}`} />
      <span>{t.immichChipName}</span>
    </Badge>
  )
  const readyCount = visibleModels.filter(model => model.status === 'ready').length

  return (
    <TooltipProvider delayDuration={200}>
    <div className="flex h-svh flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-2 border-b bg-card px-4 py-2.5 md:h-[68px] md:flex-nowrap md:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <img className="block size-[42px] rounded-[10px] object-cover shadow-[0_8px_20px_rgba(8,60,80,0.14)]" src={appIcon} alt="" />
          <div>
            <h1 className="text-xl font-bold leading-tight">Image Studio</h1>
            <p className="mt-1 text-xs text-muted-foreground">{t.appSubtitle}</p>
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2.5">
          <Badge variant="outline" className="h-[34px] gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"><Cpu size={16} /><span>{about?.profile || 'local'}</span></Badge>
          <Badge variant="outline" className="h-[34px] gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"><Database size={16} /><span>{readyCount}/{visibleModels.length || 1} models</span></Badge>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className="h-[34px] gap-2 rounded-md px-3 text-xs font-medium text-muted-foreground"><PlugZap size={16} /><span className="max-w-[220px] truncate">{about?.sd_cpp_bin || 'sd-cli'}</span></Badge>
            </TooltipTrigger>
            <TooltipContent className="max-w-[80vw] break-all"><p>{about?.sd_cpp_bin || 'sd-cli'}</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>{immichChip}</TooltipTrigger>
            <TooltipContent className="max-w-[80vw] break-all">
              <p>{t.immichChipName} · {immichLabel}</p>
              {immich?.detail && <p className="mt-1 opacity-80">{immich.detail}</p>}
            </TooltipContent>
          </Tooltip>
          <Button variant="outline" className="h-[34px] gap-2 rounded-md px-3 text-xs font-semibold text-foreground shadow-none" onClick={() => setAboutOpen(true)}>
            <Info size={16} /><span>{t.about}</span>
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                className="h-[34px] w-[34px] rounded-md shadow-none"
                onClick={cycleTheme}
                aria-label={theme === 'light' ? t.themeLight : theme === 'dark' ? t.themeDark : t.themeAuto}
              >
                {theme === 'light' ? <Sun size={16} /> : theme === 'dark' ? <Moon size={16} /> : <Monitor size={16} />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{theme === 'light' ? t.themeLight : theme === 'dark' ? t.themeDark : t.themeAuto}</TooltipContent>
          </Tooltip>
          <LocaleSwitcher />
        </div>
      </header>
      <nav className="shrink-0 border-b bg-card px-4 py-2 md:px-6">
        <Tabs value={tab} onValueChange={value => setTab(value as Tab)}>
          <TabsList>
            {tabs.map(({ key, icon: Icon, labelKey }) => (
              <TabsTrigger key={key} value={key}>
                <Icon size={16} />{t[labelKey]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </nav>
      {modelsError && (
        <div className="shrink-0 px-4 pt-3">
          <Alert variant="destructive" className="border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40">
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
        <div className="shrink-0 px-4 pt-3">
          <Alert variant="destructive" className="border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40">
            <AlertTriangle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'generate' && <GeneratePage models={models} modelsError={modelsError} onRefresh={refresh} onOpenModels={() => setTab('models')} t={t} />}
        {tab !== 'generate' && (
          <div className="p-3 pb-6 md:px-3">
            {tab === 'models' && <ModelsPage models={models} onRefresh={refresh} t={t} />}
            {tab === 'jobs' && <JobsPage t={t} />}
            {tab === 'api' && <ApiPage models={models} t={t} />}
          </div>
        )}
      </div>
      <Dialog open={aboutOpen} onOpenChange={setAboutOpen}>
        <DialogContent className="w-[min(520px,100%)] gap-0 rounded-xl p-5 sm:max-w-[520px]">
          <DialogHeader className="flex-row items-center gap-3">
            <img src={appIcon} alt="" className="size-11 rounded-[10px]" />
            <div className="min-w-0">
              <DialogTitle className="text-lg">{t.aboutTitle}</DialogTitle>
              <p className="mt-1 text-xs text-muted-foreground">{t.appSubtitle}</p>
            </div>
          </DialogHeader>
          <dl className="mt-5 grid gap-2.5">
            <div className="rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-[11px] font-bold text-muted-foreground">{t.vosAppVersion}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{about?.app_version || window.__APP_VERSION__ || t.unavailable}</dd>
            </div>
            <div className="rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-[11px] font-bold text-muted-foreground">{t.frontendImage}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{window.__FRONTEND_IMAGE__ || t.unavailable}</dd>
            </div>
            <div className="rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-[11px] font-bold text-muted-foreground">{t.backendImage}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{window.__BACKEND_IMAGE__ || t.unavailable}</dd>
            </div>
            <div className="rounded-lg bg-secondary px-3 py-2.5">
              <dt className="text-[11px] font-bold text-muted-foreground">{t.deploymentProfile}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{about?.profile || t.unavailable}</dd>
            </div>
          </dl>
        </DialogContent>
      </Dialog>
      <Toaster />
      <CompareView models={models} modelsError={modelsError} onRetryModels={refresh} onGoGenerate={() => setTab('generate')} t={t} />
    </div>
    </TooltipProvider>
  )
}
