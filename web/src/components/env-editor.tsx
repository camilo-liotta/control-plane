import { Eye, EyeOff, GitCommitHorizontal, Plus, SquareArrowOutUpRight, Trash2, TriangleAlert } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

import type { EnvFile } from "@shared/types"
import { addEnvVar, applyLfEdit, toLf, isValidEnvKey, parseEnv, removeEnvEntry, serializeEnv, setEnvKey, setEnvValue, type EnvDoc } from "@shared/env-file"

import { Button } from "@/components/ui/button"
import { ConfirmAction } from "@/components/ui/confirm-action"
import { FloatingWindow } from "@/components/ui/floating-window"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCan } from "@/lib/access"
import { ApiError, api } from "@/lib/api"
import { splitEnvPath, useEnvFiles, useEnvWindow, type EnvTarget } from "@/lib/env-files"
import { useOpenInEditor } from "@/lib/editor"
import { failed } from "@/lib/errors"
import { toneSoft } from "@/lib/status"
import { useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

/** Cómo se escribe a mano: sin corrector, sin autocompletado, sin mayúsculas solas y fuera del alcance de los gestores de claves. */
const RAW = {
  spellCheck: false,
  autoCorrect: "off",
  autoCapitalize: "off",
  autoComplete: "off",
  "data-1p-ignore": true,
  "data-lpignore": "true",
} as const

type Load = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready" }

function loadError(err: unknown): string {
  if (err instanceof ApiError && err.status === 413) return "Es más grande que el tope (256 KB): no se abre acá. Editalo en tu editor."
  if (err instanceof ApiError && err.status === 415) return "No es un archivo de texto: no se puede editar acá."
  if (err instanceof ApiError && err.status === 404) return "El archivo ya no existe."
  return err instanceof Error ? err.message : String(err)
}

/** El campo de un valor: oculto (puntos) o a la vista, y en varias líneas si el valor las tiene. */
function ValueField({ value, shown, onChange, label }: { value: string; shown: boolean; onChange: (v: string) => void; label: string }) {
  if (shown && value.includes("\n")) {
    return (
      <textarea
        {...RAW}
        aria-label={label}
        value={value}
        rows={Math.min(6, value.split("\n").length)}
        wrap="off"
        onChange={(e) => onChange(e.target.value)}
        className="min-h-8 w-full min-w-0 resize-y rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 dark:bg-input/20"
      />
    )
  }
  if (value.includes("\n")) {
    // Un valor de varias líneas oculto no se edita (un input de una línea le comería los saltos): hay que mostrarlo.
    return (
      <Input
        aria-label={`${label} (varias líneas, oculto)`}
        readOnly
        type="password"
        value={"•".repeat(12)}
        title="Valor de varias líneas: mostralo (el ojo) para editarlo"
        className="h-8 cursor-not-allowed font-mono text-xs opacity-70 md:text-xs"
      />
    )
  }
  return (
    <Input
      {...RAW}
      aria-label={label}
      // Oculto: campo de contraseña. `new-password` y los atributos de arriba evitan que se lo ofrezcan a un gestor.
      type={shown ? "text" : "password"}
      autoComplete={shown ? "off" : "new-password"}
      value={shown ? value : value.replace(/\n/g, " ")}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 font-mono text-xs md:text-xs"
    />
  )
}

/** El nombre de una variable: se edita en el lugar y se confirma al salir o con Enter; si no es válido, vuelve el anterior. */
function KeyField({ value, onCommit, taken }: { value: string; onCommit: (key: string) => void; taken: (key: string) => boolean }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const bad = draft !== value && (!isValidEnvKey(draft) || taken(draft))
  const commit = () => {
    if (draft === value) return
    if (bad) setDraft(value)
    else onCommit(draft)
  }
  return (
    <Input
      {...RAW}
      aria-label={`Nombre de ${value}`}
      aria-invalid={bad || undefined}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit()
        if (e.key === "Escape" && draft !== value) {
          e.preventDefault()
          e.stopPropagation()
          setDraft(value)
        }
      }}
      className="h-8 font-mono text-xs font-medium md:text-xs"
    />
  )
}

function VarsTable({ text, onText, revealAll }: { text: string; onText: (t: string) => void; revealAll: boolean }) {
  const doc = useMemo(() => parseEnv(text), [text])
  const rows = doc.entries.map((e, i) => ({ e, i })).filter((r): r is { e: Extract<EnvDoc["entries"][number], { kind: "var" }>; i: number } => r.e.kind === "var")
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set())
  const [newKey, setNewKey] = useState("")
  const [newValue, setNewValue] = useState("")
  const keyRef = useRef<HTMLInputElement>(null)
  const apply = (next: EnvDoc) => onText(serializeEnv(next))
  const isShown = (i: number) => revealAll || shown.has(i)
  const taken = (key: string) => rows.some((r) => r.e.key === key)
  const newBad = newKey !== "" && (!isValidEnvKey(newKey) || taken(newKey))

  const add = () => {
    if (!newKey || newBad) return
    apply(addEnvVar(doc, newKey, newValue))
    setNewKey("")
    setNewValue("")
    keyRef.current?.focus()
  }
  const remove = (index: number) => {
    apply(removeEnvEntry(doc, index))
    // Lo que estaba a la vista queda a la vista: los índices de abajo suben un lugar.
    setShown(new Set([...shown].filter((n) => n !== index).map((n) => (n > index ? n - 1 : n))))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2">
      {rows.length === 0 && <p className="py-3 text-ui text-muted-foreground">Este archivo todavía no tiene variables.</p>}
      <ul className="space-y-1.5">
        {rows.map(({ e, i }) => (
          <li key={i} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-start gap-1.5 max-[480px]:grid-cols-[minmax(0,1fr)_auto]">
            <div className="max-[480px]:col-span-2">
              <KeyField value={e.key} taken={taken} onCommit={(key) => apply(setEnvKey(doc, i, key))} />
            </div>
            <ValueField label={`Valor de ${e.key}`} value={e.value} shown={isShown(i)} onChange={(v) => apply(setEnvValue(doc, i, v))} />
            <div className="flex">
              <Button
                size="icon-sm"
                variant="ghost"
                className="mt-0.5"
                disabled={revealAll}
                aria-pressed={isShown(i)}
                aria-label={isShown(i) ? `Ocultar el valor de ${e.key}` : `Mostrar el valor de ${e.key}`}
                title={isShown(i) ? "Ocultar el valor" : "Mostrar el valor"}
                onClick={() => setShown((s) => (s.has(i) ? new Set([...s].filter((n) => n !== i)) : new Set(s).add(i)))}
              >
                {isShown(i) ? <EyeOff /> : <Eye />}
              </Button>
              <Button size="icon-sm" variant="ghost" className="mt-0.5" aria-label={`Borrar ${e.key}`} title="Borrar la variable" onClick={() => remove(i)}>
                <Trash2 />
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-start gap-1.5 border-t border-border pt-3 max-[480px]:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={(ev) => {
          ev.preventDefault()
          add()
        }}
      >
        <div className="max-[480px]:col-span-2">
          <Input
            {...RAW}
            ref={keyRef}
            aria-label="Nombre de la variable nueva"
            aria-invalid={newBad || undefined}
            placeholder="NUEVA_VARIABLE"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            className="h-8 font-mono text-xs md:text-xs"
          />
          {newBad && <p className="mt-1 text-xs text-destructive">{taken(newKey) ? "Ya existe una variable con ese nombre." : "Solo letras, números, _, . y -; no puede empezar con un número."}</p>}
        </div>
        <ValueField label="Valor de la variable nueva" value={newValue} shown={revealAll} onChange={setNewValue} />
        <Button type="submit" size="sm" variant="outline" disabled={!newKey || newBad} className="mt-0.5">
          <Plus />
          Agregar
        </Button>
      </form>
    </div>
  )
}

/** El contenido de la ventana para un archivo: se pide al abrir y vive hasta que se cierra. */
function EnvEditor({ target, file }: { target: EnvTarget; file: EnvFile | undefined }) {
  const { projectId, path } = target
  const [load, setLoad] = useState<Load>(file?.tooLarge ? { phase: "error", message: loadError(new ApiError("", 413)) } : { phase: "loading" })
  const [text, setText] = useState("")
  const [saved, setSaved] = useState("")
  const [hash, setHash] = useState("")
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [view, setView] = useState<"vars" | "text">("vars")
  const [revealAll, setRevealAll] = useState(false)
  const [reloading, setReloading] = useState(false)
  const setDirty = useEnvWindow((s) => s.setDirty)
  const bump = useEnvWindow((s) => s.bump)
  const dirty = load.phase === "ready" && text !== saved
  const tooLarge = Boolean(file?.tooLarge)

  useEffect(() => {
    if (tooLarge) return
    let alive = true
    api.envFile(projectId, path).then(
      (c) => {
        if (!alive) return
        setText(c.text)
        setSaved(c.text)
        setHash(c.hash)
        setLoad({ phase: "ready" })
      },
      (err) => alive && setLoad({ phase: "error", message: loadError(err) })
    )
    return () => {
      alive = false
    }
  }, [projectId, path, tooLarge])

  useEffect(() => {
    setDirty(dirty)
    return () => setDirty(false)
  }, [dirty, setDirty])

  useEffect(() => {
    if (!justSaved) return
    const t = setTimeout(() => setJustSaved(false), 2200)
    return () => clearTimeout(t)
  }, [justSaved])

  const save = async (baseHash: string) => {
    if (saving) return
    setSaving(true)
    try {
      const c = await api.saveEnvFile(projectId, path, text, baseHash)
      setSaved(text)
      setHash(c.hash)
      setConflict(false)
      setJustSaved(true)
      bump()
    } catch (err) {
      if (err instanceof ApiError && err.code === "changed_on_disk") setConflict(true)
      else failed("guardar el archivo")(err)
    } finally {
      setSaving(false)
    }
  }

  const reload = async () => {
    setReloading(true)
    try {
      const c = await api.envFile(projectId, path)
      setText(c.text)
      setSaved(c.text)
      setHash(c.hash)
      setConflict(false)
    } catch (err) {
      failed("recargar el archivo")(err)
    } finally {
      setReloading(false)
    }
  }

  /** "Guardar igual": se pide el contenido de nuevo solo para tener el hash actual, y se escribe lo tuyo encima. */
  const overwrite = async () => {
    try {
      const c = await api.envFile(projectId, path)
      await save(c.hash)
    } catch (err) {
      failed("guardar el archivo")(err)
    }
  }

  if (load.phase === "loading") {
    return (
      <div role="status" className="flex flex-1 items-center justify-center gap-2 text-ui text-muted-foreground">
        <Spinner />
        Abriendo el archivo…
      </div>
    )
  }
  if (load.phase === "error") {
    return (
      <div role="alert" className="flex flex-1 flex-col items-start gap-2 p-4 text-ui">
        <p className="flex items-center gap-2 font-medium">
          <TriangleAlert className="size-4 text-status-attention" />
          No se puede abrir
        </p>
        <p className="text-muted-foreground">{load.message}</p>
      </div>
    )
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
          e.preventDefault()
          e.stopPropagation()
          if (dirty) void save(hash)
        }
      }}
    >
      {file?.tracked && (
        <p role="note" className={cn("flex items-start gap-2 px-3 py-1.5 text-xs", toneSoft.attention)}>
          <GitCommitHorizontal className="mt-0.5 size-3.5 shrink-0" />
          Este archivo está en git: lo que guardes se commitea.
        </p>
      )}
      {conflict && (
        <div role="alert" className={cn("flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-xs", toneSoft.error)}>
          <span className="min-w-0 flex-1">Este archivo cambió en disco desde que lo abriste.</span>
          <Button size="xs" variant="outline" disabled={reloading} onClick={() => void reload()}>
            Recargar (perdés tus cambios)
          </Button>
          <Button size="xs" variant="outline" disabled={saving} onClick={() => void overwrite()}>
            Guardar igual
          </Button>
        </div>
      )}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <Tabs value={view} onValueChange={(v) => setView(v as "vars" | "text")}>
          <TabsList aria-label="Vista del archivo">
            <TabsTrigger value="vars" className="px-2.5">
              Variables
            </TabsTrigger>
            <TabsTrigger value="text" className="px-2.5">
              Texto
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {view === "vars" && (
          <Button size="xs" variant="ghost" className="ml-auto" aria-pressed={revealAll} onClick={() => setRevealAll((v) => !v)}>
            {revealAll ? <EyeOff /> : <Eye />}
            {revealAll ? "Ocultar todos" : "Mostrar todos"}
          </Button>
        )}
      </div>
      {view === "vars" ? (
        <VarsTable text={text} onText={setText} revealAll={revealAll} />
      ) : (
        <textarea
          {...RAW}
          aria-label="Contenido del archivo"
          wrap="off"
          // El textarea trabaja con "\n": se muestra así y lo que escribís se aplica sin perder los CRLF del archivo.
          value={toLf(text)}
          onChange={(e) => setText((prev) => applyLfEdit(prev, e.target.value))}
          className="min-h-0 flex-1 resize-none bg-card px-3 py-2 font-mono text-xs leading-relaxed outline-none dark:bg-input/10"
        />
      )}
      <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2">
        <span role="status" className={cn("flex items-center gap-1.5 text-xs", dirty ? "text-status-attention" : "text-muted-foreground")}>
          {dirty && <span aria-hidden className="size-1.5 rounded-full bg-status-attention-lamp" />}
          {dirty ? "Cambios sin guardar" : justSaved ? "Guardado" : "Sin cambios"}
        </span>
        <Button size="sm" className="ml-auto" disabled={!dirty || saving} onClick={() => void save(hash)} title="Guardar (Ctrl+S)">
          {saving && <Spinner />}
          Guardar
          <span aria-hidden className="hidden text-2xs opacity-70 sm:inline">
            Ctrl+S
          </span>
        </Button>
      </div>
    </div>
  )
}

/** La única ventana del editor de `.env`, montada una vez en la app. Desde otro dispositivo no existe. */
export function EnvEditorHost() {
  const manage = useCan("manage")
  const target = useEnvWindow((s) => s.target)
  const minimized = useEnvWindow((s) => s.minimized)
  const dirty = useEnvWindow((s) => s.dirty)
  const ask = useEnvWindow((s) => s.ask)
  const { setMinimized, requestClose, close, setAsk } = useEnvWindow.getState()
  const project = useStore((s) => (target ? s.projects[target.projectId] : undefined))
  const { files, error: listError } = useEnvFiles(target?.projectId ?? "", Boolean(target))
  const file = target ? files?.find((f) => f.path === target.path) : undefined
  const editor = useOpenInEditor(target?.projectId ?? "")
  if (!manage) return null

  const { dir, name } = target ? splitEnvPath(target.path) : { dir: "", name: "" }
  // El editor espera a saber si el archivo es muy grande (viene en la lista) antes de pedirlo.
  const ready = !target || files !== null || listError !== null

  return (
    <>
      <FloatingWindow
        open={Boolean(target)}
        title={`${name}${project ? ` · ${project.name}` : ""}`}
        heading={
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate font-mono text-xs font-semibold">{name}</span>
            {dir && <span className="truncate font-mono text-xs font-normal text-muted-foreground">{dir}/</span>}
            {project && <span className="hidden truncate text-xs font-normal text-muted-foreground sm:inline">· {project.name}</span>}
            {dirty && <span role="img" aria-label="Cambios sin guardar" title="Cambios sin guardar" className="size-1.5 shrink-0 self-center rounded-full bg-status-attention-lamp" />}
          </span>
        }
        chipLabel={
          <span className="flex items-center gap-1.5">
            <span className="truncate font-mono text-xs">{name}</span>
            {dirty && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-attention-lamp" />}
          </span>
        }
        minimized={minimized}
        onMinimizedChange={setMinimized}
        onClose={requestClose}
        storageKey="env-editor-window"
        defaultSize={{ w: 560, h: 480 }}
        actions={
          target && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label={editor.label} onClick={() => void editor.openFile(target.path)}>
                  <SquareArrowOutUpRight />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{editor.label}</TooltipContent>
            </Tooltip>
          )
        }
      >
        {target && ready && <EnvEditor key={`${target.projectId}:${target.path}`} target={target} file={file} />}
        {target && !ready && (
          <div role="status" className="flex flex-1 items-center justify-center gap-2 text-ui text-muted-foreground">
            <Spinner />
            Abriendo el archivo…
          </div>
        )}
      </FloatingWindow>
      <ConfirmAction
        open={ask !== null}
        onOpenChange={(o) => !o && setAsk(null)}
        title="Hay cambios sin guardar"
        description={
          ask?.kind === "open"
            ? `Si abrís ${splitEnvPath(ask.target.path).name}, se pierden los cambios de ${name}.`
            : `Si cerrás ${name}, se pierden los cambios que no guardaste.`
        }
        confirmLabel={ask?.kind === "open" ? "Descartar y abrir el otro" : "Descartar y cerrar"}
        onConfirm={() => {
          if (ask?.kind === "open") useEnvWindow.setState({ target: ask.target, minimized: false, dirty: false, ask: null })
          else close()
        }}
      />
    </>
  )
}
