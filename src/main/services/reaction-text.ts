// Small models sometimes write a screen reaction as a line of a script: `Alex: "Wow, ..."`
// or `Capri: "..."`. The voice read the label out loud, and with the user's name in front it sounded
// as if she was quoting something they had said.

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const OWN_LABELS = ['capri', 'capricorn', 'capricornio', 'reaction', 'reacción', 'reaccion', 'response', 'respuesta', 'say', 'digo', 'user', 'usuario']

export function stripSpeakerLabel(text: string, names: string[] = []): string {
  const known = [...OWN_LABELS, ...names.map((n) => n.trim()).filter((n) => n.length >= 2)]
  const knownLabel = new RegExp(`^[\\s*"'“”]*(?:${known.map(escapeRegex).join('|')})\\s*\\**\\s*[:：]\\s*\\**\\s*`, 'iu')
  let out = text.replace(knownLabel, '')
  // Any other one or two word label, when a quoted line follows it: that's a script, not a sentence
  out = out.replace(/^[\s*]*[\p{L}\p{N}_.'-]{2,24}(?:\s[\p{L}\p{N}_.'-]{2,24})?\s*\**\s*[:：]\s*\**\s*(?=["“])/u, '')
  return out.trim()
}
