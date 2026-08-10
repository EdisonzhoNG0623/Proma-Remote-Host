import { join } from 'node:path'
import type { ProjectPathGuard } from './path-guard.js'
import { opaqueProjectId, parseProjectName, ProjectServiceError } from './path-policy.js'

export const MAX_REGISTERED_PROJECTS = 256

export interface RegisteredProject {
  id: string
  name: string
}

export interface ProjectRegistryOptions {
  instanceId: string
  projectRoot: string
  pathGuard: ProjectPathGuard
}

export class ProjectRegistry {
  readonly projectRoot: string
  private readonly projects = new Map<string, RegisteredProject>()
  private readonly pendingProjectNames = new Set<string>()

  constructor(private readonly options: ProjectRegistryOptions) {
    this.projectRoot = options.projectRoot
  }

  async scan(): Promise<RegisteredProject[]> {
    const next = new Map<string, RegisteredProject>()
    const names = await this.options.pathGuard.listProjects(this.projectRoot)
    if (names.length > MAX_REGISTERED_PROJECTS) throw new ProjectServiceError('project_limit', 503, 'Project root exceeds the registered project limit')
    for (const rawName of names) {
      const name = parseProjectName(rawName)
      const project = { id: opaqueProjectId(this.options.instanceId, name), name }
      if (next.has(project.id)) throw new ProjectServiceError('unsafe_path', 500, 'Project identifier collision')
      next.set(project.id, project)
    }
    this.projects.clear()
    for (const [id, project] of next) this.projects.set(id, project)
    return this.list()
  }

  async list(): Promise<RegisteredProject[]> {
    return [...this.projects.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  get(projectId: string): RegisteredProject {
    const project = this.projects.get(projectId)
    if (!project) throw new ProjectServiceError('project_not_found', 404, 'Project not found')
    return project
  }

  internalPath(projectId: string): string {
    return join(this.projectRoot, this.get(projectId).name)
  }

  async create(rawName: unknown): Promise<RegisteredProject> {
    const name = parseProjectName(rawName)
    const id = opaqueProjectId(this.options.instanceId, name)
    if (this.projects.has(id) || this.pendingProjectNames.has(name)) throw new ProjectServiceError('project_exists', 409, 'Project already exists')
    if (this.projects.size + this.pendingProjectNames.size >= MAX_REGISTERED_PROJECTS) throw new ProjectServiceError('project_limit', 409, 'Registered project limit reached')
    this.pendingProjectNames.add(name)
    try {
      await this.options.pathGuard.createProject(this.projectRoot, name)
      const project = { id, name }
      this.projects.set(id, project)
      return project
    } finally { this.pendingProjectNames.delete(name) }
  }
}
