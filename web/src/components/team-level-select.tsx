import type { TeamLevel } from "@shared/types"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export const TEAM_LEVELS: Record<TeamLevel, { label: string; description: string }> = {
  solo: {
    label: "Solo la orquestadora",
    description: "Como siempre: la orquestadora propone y los workers ejecutan, sin revisores automáticos.",
  },
  medio: {
    label: "Equipo medio",
    description: "Un implementador (sesión real) y 2 judges ciegos que revisan lo que sale.",
  },
  completo: {
    label: "Equipo completo",
    description: "Suma red team, verificador contra la spec y revisor de legibilidad y resiliencia.",
  },
}

/** Elige con qué equipo trabaja la orquestadora del proyecto. */
export function TeamLevelSelect({ value, onChange, id }: { value: TeamLevel; onChange: (v: TeamLevel) => void; id?: string }) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as TeamLevel)}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(TEAM_LEVELS) as TeamLevel[]).map((l) => (
          <SelectItem key={l} value={l}>
            {TEAM_LEVELS[l].label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
