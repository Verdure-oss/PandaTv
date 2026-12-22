/** Read literal metadata only. The rule itself runs in the isolated spider VM. */
export function inspectDrpyScript(input: string): { title: string } | undefined {
  const script = input.trim()
  if (/^[{\[]/.test(script) || /^[ \t]*(?:import|export)\b/m.test(script)) return
  const declaration = /(?:^|[;}\r\n]|\*\/)[ \t]*(?:var|let|const)\s+rule\s*=\s*\{/.exec(script)
  if (!declaration) return
  const start = declaration.index + declaration[0].length
  const end = script.indexOf('}', start)
  if (end < 0) return
  const title = /(?:^|,)\s*["']?title["']?\s*:\s*(["'])([^"'\r\n]*)\1/.exec(script.slice(start, end))
  return { title: title?.[2].trim() ?? '' }
}
