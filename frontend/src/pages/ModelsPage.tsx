import { CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Cloud, DownloadCloud, ExternalLink, MoreHorizontal, RefreshCw, RotateCcw, Search, ShieldAlert, ShieldCheck, Square, WifiOff } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Panel, PanelHeading, PanelTitle } from '@/components/app/panel'
import { StatusBadge } from '@/components/app/status-badge'
import { api, ModelInfo, VRouterStatus } from '../api/client'
import { messages } from '../i18n'
import { filterModelEntries, paginateEntries, sortReadyFirst } from '../lib/modelCards'
import RemoteComputePanel from './RemoteComputePanel'

type T = typeof messages['zh-CN']
type ModelEntry = { base: ModelInfo; active: ModelInfo; variantId: string; isVariant: boolean }

const CAPABILITY_ORDER = ['txt2img', 'img2img', 'edit', 'txt2video', 'img2video', 'video']

function percent(model: ModelInfo) {
  if (model.status === 'ready') return 100
  if (model.status === 'downloading') return Math.round((model.progress ?? 0) * 100)
  return 0
}

function sizeText(bytes?: number) {
  if (!bytes) return '-'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`
}

function bytesText(model: ModelInfo) {
  if (!model.downloaded_bytes) return ''
  return model.total_bytes
    ? `${sizeText(model.downloaded_bytes)} / ${sizeText(model.total_bytes)}`
    : sizeText(model.downloaded_bytes)
}

function sizeDisplay(model: ModelInfo, t: typeof messages['zh-CN']) {
  if (model.size) return sizeText(model.size)
  if (model.status === 'downloading') return bytesText(model) || sizeText(model.total_bytes ?? undefined)
  if (model.total_bytes) return sizeText(model.total_bytes)
  if (model.files?.length) return `${model.files.length} ${t.filesCountLabel}`
  return '-'
}

function entryCapabilities(entry: ModelEntry) {
  const caps = new Set(entry.active.capabilities || [])
  const runtime = entry.active.runtime
  const isVideo = runtime?.mode === 'video' || caps.has('video')
  if (isVideo) {
    caps.add('txt2video')
    if (runtime?.ref_flag || runtime?.parameters?.reference_image) caps.add('img2video')
  }
  return Array.from(caps)
}

function displayCapabilities(caps: string[]) {
  const filtered = caps.filter(capability => capability !== 'video')
  return filtered.length ? filtered : caps
}

function capabilityLabel(capability: string, t: T) {
  const key = `capability_${capability}` as keyof T
  return typeof t[key] === 'string' ? t[key] : capability
}

function sortCapabilities(caps: string[]) {
  return [...caps].sort((a, b) => {
    const ai = CAPABILITY_ORDER.indexOf(a)
    const bi = CAPABILITY_ORDER.indexOf(b)
    if (ai === -1 && bi === -1) return a.localeCompare(b)
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })
}

export default function ModelsPage({ models, onRefresh, t }: { models: ModelInfo[]; onRefresh: () => void; t: typeof messages['zh-CN'] }) {
  const vRouterSettingsUrl = `${window.location.origin}/#/app/app-drawer/com.ictrek.v-scheduler/v-scheduler`
  const [busy, setBusy] = useState('')
  const [openMenuKey, setOpenMenuKey] = useState('')
  const [message, setMessage] = useState('')
  const [selectedCapabilities, setSelectedCapabilities] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const localPanelRef = useRef<HTMLDivElement>(null)
  const [vRouterStatus, setVRouterStatus] = useState<VRouterStatus | null>(null)
  const downloading = models.some(model => model.status === 'downloading' || model.variants?.some(variant => variant.status === 'downloading'))
  const modelEntries = useMemo(
    () => models.flatMap(model => [
      ...(model.variants || []).map(variant => ({ base: model, active: variant, variantId: variant.id || '', isVariant: true })),
      { base: model, active: model, variantId: '', isVariant: false },
    ]),
    [models],
  )
  const localEntries = useMemo(() => modelEntries.filter(entry => entry.active.source !== 'v-router'), [modelEntries])
  const remoteEntries = useMemo(() => modelEntries.filter(entry => entry.active.source === 'v-router'), [modelEntries])
  const vRouterReachable = remoteEntries.length > 0 || Boolean(vRouterStatus?.reachable)
  const vRouterModelCount = remoteEntries.length || vRouterStatus?.eligible_models || 0
  const capabilityOptions = useMemo(
    () => sortCapabilities(Array.from(new Set(localEntries.flatMap(entry => displayCapabilities(entryCapabilities(entry)))))),
    [localEntries],
  )
  const filteredEntries = useMemo(() => {
    const byCapability = selectedCapabilities.length === 0
      ? localEntries
      : localEntries.filter(entry => {
        const caps = entryCapabilities(entry)
        return selectedCapabilities.every(capability => caps.includes(capability))
      })
    const matched = filterModelEntries(byCapability, query, entry =>
      `${entry.base.name} ${entry.base.key} ${entry.active.name} ${entry.active.model_id} ${entry.active.family}`,
    )
    return sortReadyFirst(matched, entry => entry.active.status === 'ready')
  }, [localEntries, selectedCapabilities, query])
  const pagedEntries = useMemo(() => paginateEntries(filteredEntries, page), [filteredEntries, page])
  const goToPage = (nextPage: number) => {
    setPage(nextPage)
    localPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const refreshVRouterStatus = () => api.vRouterStatus()
    .then(setVRouterStatus)
    .catch(error => setVRouterStatus({ configured: true, reachable: false, api_url: '', eligible_models: 0, error: error.message || String(error) }))

  useEffect(() => {
    refreshVRouterStatus()
  }, [])

  useEffect(() => {
    if (!downloading) return
    const timer = setInterval(() => onRefresh(), 3000)
    return () => clearInterval(timer)
  }, [downloading, onRefresh])

  const run = async (model: ModelInfo, variant: string, action: 'pull' | 'pull-force' | 'stop' | 'sync') => {
    setBusy(`${model.key}:${variant}:${action}`)
    setMessage('')
    try {
      if (action === 'pull') await api.pullModel(model.key, false, variant)
      else if (action === 'pull-force') await api.pullModel(model.key, true, variant)
      else if (action === 'stop') await api.stopModel(model.key, variant)
      else await api.syncModel(model.key)
      setMessage(action === 'pull' ? t.pullSubmitted : action === 'pull-force' ? t.pullSubmitted : action === 'stop' ? t.stopSubmitted : t.syncSubmitted)
      onRefresh()
    } catch (e: any) {
      setMessage(e.message || t.modelActionFailed)
    } finally {
      setBusy('')
    }
  }

  return (
    <Tabs defaultValue="local" className="gap-2.5">
      <TabsList variant="line" className="w-full border-b sm:w-fit">
        <TabsTrigger value="local">{t.localModels}</TabsTrigger>
        <TabsTrigger value="remote">{t.remoteModels}</TabsTrigger>
        <TabsTrigger value="compute">{t.computeBackend}</TabsTrigger>
      </TabsList>
      <TabsContent value="compute" className="grid grid-cols-1 gap-2.5">
        <RemoteComputePanel models={models} t={t} />
      </TabsContent>
      <TabsContent value="remote" className="grid grid-cols-1 gap-2.5">
        <Panel className="p-3">
        <PanelHeading className="mb-3">
          <div>
            <PanelTitle className="flex items-center gap-2"><Cloud size={17} />{t.vRouterCloudModels}</PanelTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">{t.vRouterCloudModelsHelp}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <a
                href={vRouterSettingsUrl}
                target="_top"
              >
                <ExternalLink size={15} />{t.openVRouter}
              </a>
            </Button>
            <Button variant="outline" onClick={() => { onRefresh(); refreshVRouterStatus() }}><RefreshCw size={15} />{t.refresh}</Button>
          </div>
        </PanelHeading>
        <Alert className="mb-3">
          {vRouterReachable ? <ShieldCheck size={16} /> : <WifiOff size={16} />}
          <AlertDescription>
            <strong>{vRouterReachable ? t.vRouterConnected : t.vRouterUnavailable}</strong>
            {vRouterReachable
              ? ` · ${vRouterModelCount} ${t.vRouterModelCount}`
              : vRouterStatus?.error ? ` · ${vRouterStatus.error}` : ''}
          </AlertDescription>
        </Alert>
        {remoteEntries.length === 0 ? (
          <Empty className="border py-6">
            <EmptyHeader>
              <EmptyTitle>{vRouterReachable ? t.vRouterNoModels : t.vRouterUnavailable}</EmptyTitle>
              <EmptyDescription>{vRouterReachable ? t.vRouterCloudModelsHelp : (vRouterStatus?.error || t.vRouterCloudModelsHelp)}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fit,minmax(300px,1fr))]">
            {remoteEntries.map(entry => (
              <Card className="gap-0 py-0 transition-colors hover:border-primary/40" key={entry.base.key}>
                <CardHeader className="px-4 py-3">
                  <CardTitle className="truncate text-sm">{entry.active.name}</CardTitle>
                  <CardDescription className="line-clamp-2 text-xs">{entry.active.description}</CardDescription>
                  <CardAction>
                    <StatusBadge status="ready" className="whitespace-nowrap"><ShieldCheck size={14} />{t.modelReady}</StatusBadge>
                  </CardAction>
                </CardHeader>
                <CardContent className="space-y-2 border-t px-4 py-3">
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="secondary">V-Router</Badge>
                    {displayCapabilities(entryCapabilities(entry)).map(capability => <Badge variant="outline" key={capability}>{capabilityLabel(capability, t)}</Badge>)}
                  </div>
                  <code className="block truncate rounded-md bg-muted px-2 py-1 font-mono text-xs">{entry.active.model_id}</code>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </Panel>
      </TabsContent>
      <TabsContent value="local" className="grid grid-cols-1 gap-2.5">
      <Panel className="p-3" ref={localPanelRef}>
        <PanelHeading className="mb-3">
          <div>
            <PanelTitle>{t.localModels}</PanelTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">{t.localModelsHelp}</p>
          </div>
          <Button variant="outline" onClick={onRefresh}><RefreshCw size={15} />{t.refresh}</Button>
        </PanelHeading>
        {message && (
          <Alert className="mb-3">
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        )}
        {localEntries.length === 0 && (
          <Empty className="border-0 py-6">
            <EmptyHeader>
              <EmptyTitle>{t.noModelsConfigured}</EmptyTitle>
              <EmptyDescription>{t.modelManagementHelp}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {localEntries.length > 0 && (
          <div className="my-3 flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-56">
              <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={event => { setQuery(event.target.value); setPage(1) }}
                placeholder={t.modelSearchPlaceholder}
                aria-label={t.modelSearchPlaceholder}
                className="h-8 pl-8 text-xs"
              />
            </div>
            {capabilityOptions.length > 0 && (
              <>
                <span className="text-xs font-medium text-muted-foreground" title={t.capabilityFilterHelp}>{t.capabilityFilter}</span>
                <ToggleGroup
                  type="multiple"
                  variant="outline"
                  spacing={1}
                  className="flex-wrap"
                  value={selectedCapabilities}
                  onValueChange={value => { setSelectedCapabilities(value); setPage(1) }}
                >
                  {capabilityOptions.map(capability => (
                    <ToggleGroupItem key={capability} value={capability}>
                      {capabilityLabel(capability, t)}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                {selectedCapabilities.length > 0 && (
                  <Button variant="ghost" size="sm" className="shrink-0" onClick={() => { setSelectedCapabilities([]); setPage(1) }}>
                    {t.clearCapabilityFilters}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
        {localEntries.length > 0 && filteredEntries.length === 0 && (
          <Empty className="border-0 py-6">
            <EmptyHeader>
              <EmptyTitle>{query.trim() ? t.modelSearchEmpty : t.noModelsMatchFilter}</EmptyTitle>
              {!query.trim() && <EmptyDescription>{t.capabilityFilterHelp}</EmptyDescription>}
            </EmptyHeader>
          </Empty>
        )}
        <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fit,minmax(300px,1fr))] max-lg:grid-cols-1">
          {pagedEntries.items.map(entry => {
            const model = entry.base
            const active = entry.active
            const capabilities = displayCapabilities(entryCapabilities(entry))
            const ready = active.status === 'ready'
            const downloading = active.status === 'downloading'
            const failed = active.status === 'failed'
            const entryKey = `${model.key}:${entry.variantId || 'default'}`
            const cardBusy = busy.startsWith(`${model.key}:${entry.variantId}:`)
            const summary = [sizeDisplay(active, t), capabilities.map(capability => capabilityLabel(capability, t)).join(' / ')].filter(Boolean).join(' · ')
            const metaFields: [string, string][] = [
              [t.modelVariant, entry.isVariant ? `${active.name} (${entry.variantId})` : t.defaultModelVariant],
              [t.source, active.source],
              [t.family, active.family],
              [t.paramsLabel, active.params || '-'],
              [t.loadPath, active.resolved_path || active.access_path],
              [t.expectedFiles, active.expected_files.join(', ')],
            ]
            return (
              <Card className="gap-0 py-0 transition-colors hover:border-primary/40" key={entryKey}>
                <CardHeader className="px-4 py-3">
                  <CardTitle className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="min-w-0 truncate">{entry.isVariant ? `${model.name} · ${active.name}` : model.name}</span>
                    {active.preferred && <Badge variant="secondary">{t.preferredModel}</Badge>}
                  </CardTitle>
                  <CardDescription className="truncate text-xs" title={summary}>{summary}</CardDescription>
                  <CardAction>
                    <StatusBadge status={ready ? 'ready' : downloading ? 'downloading' : failed ? 'failed' : 'pending'} className="whitespace-nowrap">
                      {ready && <ShieldCheck size={14} />}
                      {failed && <ShieldAlert size={14} />}
                      {downloading && <Spinner className="size-3.5" />}
                      {ready ? t.modelReady : failed ? t.modelFailed : downloading ? t.modelDownloading : t.modelMissing}
                    </StatusBadge>
                  </CardAction>
                </CardHeader>
                <CardContent className="space-y-2 border-t px-4 py-3">
                  {downloading && (
                    <div className="space-y-1">
                      <Progress max={100} value={percent(active)} />
                      {active.current_file && (
                        <p className="truncate text-xs text-muted-foreground">
                          {t.downloadingFile}: {active.current_file}{bytesText(active) && ` · ${bytesText(active)}`}
                        </p>
                      )}
                    </div>
                  )}
                  {failed && active.error && <p className="break-all text-xs text-destructive">{active.error}</p>}
                  <Collapsible>
                    <div className="flex min-w-0 items-center gap-2">
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="xs" className="group shrink-0 text-muted-foreground">
                          <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
                          {t.modelDetails}
                        </Button>
                      </CollapsibleTrigger>
                      <span className="min-w-0 flex-1 truncate text-right font-mono text-xs text-muted-foreground" title={active.model_id}>{active.model_id}</span>
                    </div>
                    <CollapsibleContent className="space-y-2 py-2">
                      {active.description && <p className="text-xs text-muted-foreground">{active.description}</p>}
                      <dl className="grid grid-cols-1 gap-1.5 text-xs">
                        {metaFields.map(([label, value]) => (
                          <div className="flex min-w-0 items-baseline justify-between gap-3" key={label}>
                            <dt className="shrink-0 text-muted-foreground">{label}</dt>
                            <dd className="min-w-0 truncate font-mono" title={value}>{value}</dd>
                          </div>
                        ))}
                      </dl>
                    </CollapsibleContent>
                  </Collapsible>
                </CardContent>
                <CardFooter className="gap-2 px-4 py-3">
                  <Button
                    size="sm"
                    className="flex-1"
                    disabled={ready || downloading || cardBusy}
                    onClick={() => run(model, entry.variantId, 'pull')}
                  >
                    {ready ? <CheckCircle2 size={15} /> : <DownloadCloud size={15} />}
                    {ready ? t.downloaded : downloading ? `${t.modelDownloading} ${percent(active)}%` : t.downloadModel}
                  </Button>
                  <DropdownMenu
                    modal={false}
                    open={openMenuKey === entryKey}
                    onOpenChange={open => setOpenMenuKey(prev => (open ? entryKey : prev === entryKey ? '' : prev))}
                  >
                    <DropdownMenuTrigger
                      asChild
                      onPointerDown={event => {
                        if (openMenuKey && openMenuKey !== entryKey) {
                          event.preventDefault()
                          event.stopPropagation()
                          setOpenMenuKey(entryKey)
                        }
                      }}
                    >
                      <Button size="icon-sm" variant="outline" aria-label={t.actions}>
                        <MoreHorizontal size={15} />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {downloading && (
                        <DropdownMenuItem disabled={cardBusy} onSelect={() => run(model, entry.variantId, 'stop')}>
                          <Square size={15} />{t.stopDownload}
                        </DropdownMenuItem>
                      )}
                      {(downloading || ready || failed) && (
                        <DropdownMenuItem disabled={cardBusy} onSelect={() => run(model, entry.variantId, 'pull-force')}>
                          <RotateCcw size={15} />{t.redownload}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem disabled={cardBusy} onSelect={() => run(model, entry.variantId, 'sync')}>
                        <RefreshCw size={15} />{t.syncModel}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </CardFooter>
              </Card>
            )
          })}
        </div>
        {localEntries.length > 0 && filteredEntries.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t.modelCount.replace('{count}', String(filteredEntries.length))}</span>
            {pagedEntries.totalPages > 1 && (
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagedEntries.page <= 1}
                  onClick={() => goToPage(pagedEntries.page - 1)}
                >
                  <ChevronLeft size={14} />{t.prevPage}
                </Button>
                <span>{t.pageIndicator.replace('{current}', String(pagedEntries.page)).replace('{total}', String(pagedEntries.totalPages))}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pagedEntries.page >= pagedEntries.totalPages}
                  onClick={() => goToPage(pagedEntries.page + 1)}
                >
                  {t.nextPage}<ChevronRight size={14} />
                </Button>
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel className="p-3">
        <PanelTitle>{t.modelHubPathGuide}</PanelTitle>
        <p className="mt-0.5 text-xs text-muted-foreground">{t.modelHubPathHelp}</p>
        <Table className="mt-3 table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[45%] sm:w-[240px]">{t.models}</TableHead>
              <TableHead>{t.loadPath}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredEntries.map(entry => (
              <TableRow key={`${entry.base.key}:${entry.variantId || 'default'}`}>
                <TableCell className="truncate font-medium">{entry.isVariant ? `${entry.base.name} · ${entry.active.name}` : entry.base.name}</TableCell>
                <TableCell className="truncate font-mono text-xs text-muted-foreground" title={entry.active.access_path}>{entry.active.access_path}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Panel>
      </TabsContent>
    </Tabs>
  )
}
