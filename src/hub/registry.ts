import type { HubNodeConfig } from "./config.js";

export type HubConfiguredProject = {
  readonly projectId: string;
  readonly name: string;
  readonly node: HubNodeConfig;
};

export class HubRouteRegistry {
  private readonly nodes: readonly HubNodeConfig[];
  private readonly projects: readonly HubConfiguredProject[];
  private readonly byProjectId: ReadonlyMap<string, HubConfiguredProject>;

  constructor(nodes: HubNodeConfig[]) {
    const clonedNodes: HubNodeConfig[] = nodes.map((node) => {
      const projects = node.projects.map((project) => ({ ...project }));
      Object.freeze(projects);
      const cloned = { ...node, projects };
      Object.freeze(cloned);
      return cloned;
    });
    Object.freeze(clonedNodes);
    this.nodes = clonedNodes;
    const projects: HubConfiguredProject[] = [];
    for (const node of this.nodes) {
      for (const project of node.projects) {
        projects.push(
          Object.freeze({
            projectId: project.projectId,
            name: project.name,
            node
          })
        );
      }
    }
    this.projects = Object.freeze(projects);
    this.byProjectId = new Map(
      this.projects.map((project) => [project.projectId, project] as const)
    );
  }

  listNodes(): readonly HubNodeConfig[] {
    return this.nodes;
  }

  listProjects(): readonly HubConfiguredProject[] {
    return this.projects;
  }

  resolveProject(projectId: string): HubConfiguredProject | undefined {
    return this.byProjectId.get(projectId);
  }
}
