import { useEffect, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"

import type { CompactMode, Project, ProjectSettings } from "@shared/types"

import { comeBackFromAfk } from "@/components/afk-dialog"
import { COMPACT_MODES } from "@/components/context-meter"
import { EffortSelect, ModelSelect } from "@/components/new-session-dialog"
import { Button } from "@/components/ui/button"
import { ConfirmAction } from "@/components/ui/confirm-action"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { TeamLevelSelect, TEAM_LEVELS } from "@/components/team-level-select"
import { SPECIALIST_LABELS } from "@shared/specialist-labels"
import { Textarea } from "@/components/ui/textarea"
import { afkOf, afkSummary } from "@/lib/afk"
import { api } from "@/lib/api"
import { shortPath } from "@/lib/format"
import { effortName, effortsFor, modelName } from "@/lib/models"
import { useModels } from "@/lib/store"
import { useUi } from "@/lib/ui"

export function ProjectSettingsDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const [, navigate] = useLocation()
  const setUi = useUi((s) => s.set)
  const [name, setName] = useState(project.name)
  const [settings, setSettings] = useState<ProjectSettings>(project.settings)
  const [saving, setSaving] = useState(false)
  const afk = afkOf(project)

  useEffect(() => {
    if (open) {
      setName(project.name)
      setSettings(project.settings)
    }
  }, [open, project])

  const set = <K extends keyof ProjectSettings>(key: K, value: ProjectSettings[K]) =>
    setSettings((s) => ({ ...s, [key]: value }))

  const save = async () => {
    setSaving(true)
    try {
      await api.updateProject(project.id, { name, settings })
      toast.success("Configuración guardada")
      onOpenChange(false)
    } catch (err) {
      toast.error("No se pudo guardar la configuración", { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  // Si falla, ConfirmAction muestra el error y queda abierto.
  const archive = async () => {
    await api.archiveProject(project.id)
    toast.success(`Proyecto ${project.name} archivado`)
    onOpenChange(false)
    navigate("/")
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Ajustes de {project.name}</DialogTitle>
          <DialogDescription className="truncate font-mono text-xs" title={project.repoPath}>
            {shortPath(project.repoPath)}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="p-name">Nombre</FieldLabel>
            <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>

          <FieldSeparator>Orquestación</FieldSeparator>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel>Modo AFK</FieldLabel>
              <FieldDescription>
                {afk
                  ? `${afkSummary(afk)}. La orquestadora envía sus prompts, planes y sesiones nuevas sin esperarte.`
                  : "Cuando te vas, la orquestadora envía sus prompts, planes y sesiones nuevas sin esperar tu aprobación, hasta que vuelvas, se acabe el tiempo o se gaste el tope."}
              </FieldDescription>
            </FieldContent>
            {afk ? (
              <Button type="button" variant="outline" size="sm" onClick={() => void comeBackFromAfk(project)}>
                Volver
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onOpenChange(false)
                  setUi({ afkFor: project.id })
                }}
              >
                Ponerse AFK…
              </Button>
            )}
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="p-window">Ventana para agrupar resultados</FieldLabel>
              <FieldDescription>
                Segundos que espera después del último resultado antes de entregarle la cola a la orquestadora, para
                juntar los que terminan casi al mismo tiempo.
              </FieldDescription>
            </FieldContent>
            <Input
              id="p-window"
              type="number"
              min={0}
              max={600}
              className="w-24"
              value={settings.batchWindowSec}
              onChange={(e) => set("batchWindowSec", Number(e.target.value))}
            />
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="p-edit">La orquestadora puede editar archivos</FieldLabel>
              <FieldDescription>Por defecto solo lee el repo y escribe prompts. Aplica al reiniciarla.</FieldDescription>
            </FieldContent>
            <Switch
              id="p-edit"
              checked={settings.orchestratorCanEdit}
              onCheckedChange={(v) => set("orchestratorCanEdit", v)}
            />
          </Field>

          <FieldSeparator>Equipo</FieldSeparator>
          <Field>
            <FieldLabel htmlFor="p-team">Equipo de la orquestadora</FieldLabel>
            <TeamLevelSelect id="p-team" value={settings.teamLevel} onChange={(v) => set("teamLevel", v)} />
            <FieldDescription>{TEAM_LEVELS[settings.teamLevel].description} Aplica al reiniciar la orquestadora.</FieldDescription>
          </Field>
          {settings.teamLevel !== "solo" && (
            <Field>
              <FieldLabel>Especialistas por área</FieldLabel>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(SPECIALIST_LABELS).map(([key, label]) => {
                  const on = settings.teamSpecialists.length === 0 || settings.teamSpecialists.includes(key)
                  const toggle = () => {
                    const current = settings.teamSpecialists.length === 0 ? Object.keys(SPECIALIST_LABELS) : settings.teamSpecialists
                    const next = on ? current.filter((k) => k !== key) : [...current, key]
                    // Vacío significa "todos": sacar el último los volvería a prender a todos.
                    if (!next.length) return void toast.info("Tiene que quedar al menos un especialista activo")
                    set("teamSpecialists", next.length === Object.keys(SPECIALIST_LABELS).length ? [] : next)
                  }
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={on}
                      onClick={toggle}
                      className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${on ? "border-primary/40 bg-primary/10 text-foreground" : "border-border text-muted-foreground"}`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
              <FieldDescription>
                Revisores expertos con rúbrica propia. La orquestadora elige los que corresponden según lo que toca cada cambio. Aplica al reiniciarla.
              </FieldDescription>
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="p-team-notes">Criterios del proyecto para el equipo</FieldLabel>
            <Textarea
              id="p-team-notes"
              value={settings.teamInstructions}
              onChange={(e) => set("teamInstructions", e.target.value)}
              placeholder="Qué es crítico acá, el foco del red team, convenciones que los judges tienen que exigir…"
              className="min-h-20"
            />
            <FieldDescription>Se suma a las reglas de cada rol. El equipo ya se adapta solo leyendo el repo y usa siempre Engram.</FieldDescription>
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="p-review">Revisar los prompts de los subagentes</FieldLabel>
              <FieldDescription>
                Antes de lanzar los subagentes, un revisor aprueba o rechaza cada prompt contra el plan acordado.
              </FieldDescription>
            </FieldContent>
            <Switch id="p-review" checked={settings.promptReview} onCheckedChange={(v) => set("promptReview", v)} />
          </Field>

          <FieldSeparator>Compactación</FieldSeparator>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel>Cuando Claude va a compactar solo</FieldLabel>
              <FieldDescription>
                {COMPACT_MODES[settings.compactMode].description} En cualquier modo podés compactar cuando quieras eligiendo qué
                queda, desde el indicador de contexto de cada sesión o con /compact.
              </FieldDescription>
            </FieldContent>
            <Select value={settings.compactMode} onValueChange={(v) => set("compactMode", v as CompactMode)}>
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(COMPACT_MODES) as CompactMode[]).map((m) => (
                  <SelectItem key={m} value={m}>
                    {COMPACT_MODES[m].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {settings.compactMode === "ask" && (
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="p-wait">Minutos que te espera</FieldLabel>
                <FieldDescription>
                  Mientras tanto la sesión queda frenada. Si no elegís a tiempo, compacta como siempre y sigue trabajando.
                </FieldDescription>
              </FieldContent>
              <Input
                id="p-wait"
                type="number"
                min={1}
                max={45}
                className="w-24"
                value={settings.compactWaitMin}
                onChange={(e) => set("compactWaitMin", Number(e.target.value))}
              />
            </Field>
          )}

          <FieldSeparator>Modelos</FieldSeparator>
          <FieldDescription>
            La orquestadora piensa y reparte: conviene Opus. Las sesiones ejecutan lo que ella define: con Sonnet alcanza
            y gasta menos. Cada propuesta puede elegir otro.
          </FieldDescription>
          <ModelRow
            projectId={project.id}
            id="p-orch-model"
            label="Orquestadora"
            description="Aplica al reiniciarla."
            model={settings.defaultModel}
            effort={settings.defaultEffort}
            onChange={(model, effort) => setSettings((s) => ({ ...s, defaultModel: model, defaultEffort: effort }))}
          />
          <ModelRow
            projectId={project.id}
            id="p-worker-model"
            label="Sesiones"
            description="Las que creás vos y las que propone la orquestadora sin elegir modelo. Aplica desde que arrancan o se reanudan."
            model={settings.workerModel}
            effort={settings.workerEffort}
            inherit={{ model: settings.defaultModel, effort: settings.defaultEffort }}
            onChange={(model, effort) => setSettings((s) => ({ ...s, workerModel: model, workerEffort: effort }))}
          />

          <FieldSeparator>Instrucciones del proyecto</FieldSeparator>
          <Field>
            <FieldLabel htmlFor="p-worker">Para todos los workers</FieldLabel>
            <Textarea
              id="p-worker"
              value={settings.workerInstructions}
              onChange={(e) => set("workerInstructions", e.target.value)}
              placeholder="Convenciones de commits, comandos para correr tests, zonas del repo que no se tocan…"
              className="min-h-24"
            />
            <FieldDescription>Se suman al protocolo de cada worker. Aplican desde que la sesión arranca o se reanuda.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="p-orch">Para la orquestadora</FieldLabel>
            <Textarea
              id="p-orch"
              value={settings.orchestratorInstructions}
              onChange={(e) => set("orchestratorInstructions", e.target.value)}
              placeholder="Objetivo del proyecto, prioridades, cómo te gusta que te resuma las revisiones…"
              className="min-h-24"
            />
          </Field>

          {/* Lo que saca al proyecto, al final y lejos de Guardar: ninguna de las dos se guarda con el resto. */}
          <FieldSeparator>Archivar o borrar</FieldSeparator>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel>Archivar el proyecto</FieldLabel>
              <FieldDescription>Detiene sus sesiones y lo saca de la barra lateral. Lo restaurás desde el inicio, en Archivados.</FieldDescription>
            </FieldContent>
            <ConfirmAction
              title={`¿Archivar ${project.name}?`}
              description={
                <>
                  <p>Se detienen todas sus sesiones y deja de aparecer en la barra lateral.</p>
                  <p>No se borra nada: lo restaurás cuando quieras desde el inicio, en Archivados.</p>
                </>
              }
              confirmLabel="Archivar"
              destructive={false}
              onConfirm={archive}
            >
              <Button variant="outline" className="shrink-0">
                Archivar…
              </Button>
            </ConfirmAction>
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel>Borrar el proyecto</FieldLabel>
              <FieldDescription>Se pierden sus sesiones, su historial y sus tareas. No toca el repo.</FieldDescription>
            </FieldContent>
            <Button
              variant="outline"
              className="shrink-0"
              // Los ajustes quedan abiertos abajo: si cancelás el borrado, no perdés lo que estabas editando.
              onClick={() => setUi({ deleteFor: project.id })}
            >
              Borrar proyecto…
            </Button>
          </Field>
        </FieldGroup>
        <DialogFooter sticky>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving && <Spinner />}
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Modelo y esfuerzo de la orquestadora o de las sesiones. Con `inherit` (las sesiones), null es
 * "Igual que la orquestadora"; sin él, "El de tu configuración".
 */
function ModelRow({
  projectId,
  id,
  label,
  description,
  model,
  effort,
  inherit,
  onChange,
}: {
  projectId: string
  id: string
  label: string
  description: string
  model: string | null
  effort: string | null
  inherit?: { model: string | null; effort: string | null }
  onChange: (model: string | null, effort: string | null) => void
}) {
  const models = useModels(projectId)
  const efforts = effortsFor(models, model ?? inherit?.model ?? null)
  const same = (v: string | null) => (v ? `Igual que la orquestadora (${v})` : "Igual que la orquestadora")
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className="grid gap-2 sm:grid-cols-[1.4fr_1fr]">
        <ModelSelect
          projectId={projectId}
          id={id}
          value={model}
          // Si el modelo nuevo no tiene el esfuerzo elegido, vuelve al heredado.
          onChange={(v) => onChange(v, effort && effortsFor(models, v ?? inherit?.model ?? null).includes(effort) ? effort : null)}
          placeholder={inherit ? same(inherit.model && modelName(models, inherit.model)) : undefined}
        />
        <EffortSelect
          value={effort}
          onChange={(v) => onChange(model, v)}
          efforts={efforts}
          placeholder={inherit ? same(inherit.effort && effortName(inherit.effort)) : undefined}
          aria-label={`Esfuerzo: ${label.toLowerCase()}`}
        />
      </div>
      <FieldDescription>{description}</FieldDescription>
    </Field>
  )
}
