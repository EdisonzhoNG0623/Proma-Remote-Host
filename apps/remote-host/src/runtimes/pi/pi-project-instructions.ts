const MAX_PROJECT_INSTRUCTIONS_BYTES = 1024 * 1024

export interface PiProjectInstructionReader {
  readText(projectId: string, path: 'AGENTS.md'): Promise<{ text: string; size: number }>
}

/**
 * Reads only the authorized project's root AGENTS.md through the Host path guard.
 * Pi's default ancestor discovery must remain disabled in the worker ResourceLoader.
 */
export async function loadPiProjectInstructions(projectId: string, reader: PiProjectInstructionReader): Promise<string | undefined> {
  try {
    const result = await reader.readText(projectId, 'AGENTS.md')
    if (!Number.isSafeInteger(result.size) || result.size < 0 || result.size > MAX_PROJECT_INSTRUCTIONS_BYTES || Buffer.byteLength(result.text, 'utf8') !== result.size) throw new Error('Project instructions exceed the Pi limit')
    return result.text
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'not_found' || code === 'file_not_found' || code === 'ENOENT') return undefined
    throw error
  }
}
