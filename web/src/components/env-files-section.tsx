import { ChevronRight, FileKey2, SquareArrowOutUpRight } from "lucide-react"
import { useLocation } from "wouter"

import type { EnvFile } from "@shared/types"

import { routeIds } from "@/components/shortcuts"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { LoadError } from "@/components/ui/load-error"
import { SidebarGroup, SidebarGroupLabel, SidebarMenu, SidebarMenuAction, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { createEnvFromTemplate, splitEnvPath, useEnvFiles, useEnvWindow } from "@/lib/env-files"
import { useOpenInEditor } from "@/lib/editor"
import { usePanelSections } from "@/lib/panel-sections"
import { toneSoft } from "@/lib/status"
import { useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

function EnvFileRow({ projectId, file }: { projectId: string; file: EnvFile }) {
  const open = useEnvWindow((s) => s.open)
  const active = useEnvWindow((s) => s.target?.projectId === projectId && s.target.path === file.path)
  const editor = useOpenInEditor(projectId)
  // En móvil la barra es un panel encima de la página: se cierra para ver la ventana.
  const { isMobile, setOpenMobile } = useSidebar()
  const { dir, name } = splitEnvPath(file.path)
  const keys = `${file.keys} ${file.keys === 1 ? "variable" : "variables"}`
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        onClick={() => {
          open({ projectId, path: file.path })
          if (isMobile) setOpenMobile(false)
        }}
        title={`${file.path} · ${keys}${file.tooLarge ? " · muy grande para abrirlo acá" : ""}`}
        className="h-auto items-start gap-2 py-1 pr-8 text-ui"
      >
        <FileKey2 className="mt-0.5 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-mono text-xs font-medium">{name}</span>
            {file.template && <span className="shrink-0 rounded-full bg-muted px-1.5 text-2xs font-medium text-muted-foreground">plantilla</span>}
            {file.tracked && !file.template && (
              <span className={cn("shrink-0 rounded-full px-1.5 text-2xs font-semibold", toneSoft.attention)} title="Está en git: lo que guardes se commitea">
                en git
              </span>
            )}
          </span>
          <span className="truncate text-2xs text-muted-foreground">
            {dir ? `${dir}/ · ` : ""}
            {file.tooLarge ? "muy grande" : keys}
            {file.tracked && file.template ? " · en git" : ""}
          </span>
        </span>
      </SidebarMenuButton>
      {editor.can && (
        <Tooltip>
          <TooltipTrigger asChild>
            <SidebarMenuAction showOnHover aria-label={`${editor.label}: ${file.path}`} onClick={() => void editor.openFile(file.path)} className="top-1.5">
              <SquareArrowOutUpRight />
            </SidebarMenuAction>
          </TooltipTrigger>
          <TooltipContent side="right">{editor.label}</TooltipContent>
        </Tooltip>
      )}
    </SidebarMenuItem>
  )
}

/** Los `.env` del proyecto en el que estás (su tablero o una de sus sesiones). Plegada por defecto y recordada. */
export function EnvFilesSection() {
  const [location] = useLocation()
  const { projectId } = routeIds(location)
  const project = useStore((s) => (projectId ? s.projects[projectId] : undefined))
  const open = usePanelSections((s) => Boolean(s.open["sidebar-env-files"]))
  const toggle = usePanelSections((s) => s.toggle)
  const { files, error, reload } = useEnvFiles(project?.id ?? "", Boolean(project) && open)
  if (!project) return null

  const real = files?.filter((f) => !f.template) ?? []
  const template = files?.find((f) => f.template)
  return (
    <Collapsible open={open} onOpenChange={(o) => toggle("sidebar-env-files", o)} asChild>
      <SidebarGroup className="shrink-0 border-t border-sidebar-border/70 py-1.5">
        <SidebarGroupLabel asChild className="eyebrow">
          <CollapsibleTrigger className="w-full cursor-pointer gap-1 hover:text-foreground">
            <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />
            Variables de entorno
            {files && files.length > 0 && <span className="ml-auto font-normal tabular-nums">{files.length}</span>}
          </CollapsibleTrigger>
        </SidebarGroupLabel>
        {/* Con muchos archivos, scroll propio: no le come el lugar a las sesiones. */}
        <CollapsibleContent className="max-h-[min(36vh,14rem)] overflow-y-auto">
          {error && !files ? (
            <div className="px-2 py-1">
              <LoadError what="los .env" error={error} onRetry={reload} compact />
            </div>
          ) : !files ? (
            <div className="space-y-1.5 px-2 py-1" role="status" aria-label="Buscando los .env">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-2/3" />
            </div>
          ) : files.length === 0 ? (
            <p className="px-2 py-1.5 text-ui text-muted-foreground">No hay archivos .env</p>
          ) : (
            <SidebarMenu className="gap-0.5">
              {files.map((f) => (
                <EnvFileRow key={f.path} projectId={project.id} file={f} />
              ))}
            </SidebarMenu>
          )}
          {files && real.length === 0 && template && (
            <div className="px-2 py-1">
              {files.length > 0 && <p className="pb-1.5 text-ui text-muted-foreground">No hay un .env, solo la plantilla.</p>}
              <Button size="xs" variant="outline" onClick={() => void createEnvFromTemplate(project.id, template)} className="h-auto max-w-full py-1 whitespace-normal">
                Crear .env desde {splitEnvPath(template.path).name}
              </Button>
            </div>
          )}
        </CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  )
}
