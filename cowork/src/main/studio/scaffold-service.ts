/**
 * App Studio scaffolding service.
 *
 * This exposes the core TemplateEngine without reimplementing project
 * generation. `targetDir` is the final project directory; the core API receives
 * its parent as `outputDir` plus the basename as `projectName`.
 *
 * @module main/studio/scaffold-service
 */

import { basename } from 'path';
import { loadCoreModule } from '../utils/core-loader.js';
import { resolveStudioDestination, StudioDestinationError } from './studio-destination.js';

export type StudioTemplateId = 'react-tailwind' | 'react-ts' | 'express-api' | 'node-cli' | 'expo-rn';
export type StudioTemplateVars = Record<string, string | boolean>;

export interface TemplateCard {
  id: StudioTemplateId;
  label: string;
  description: string;
  category: 'web' | 'api' | 'cli' | 'mobile';
}

export interface ScaffoldProjectInput {
  template: StudioTemplateId;
  targetDir: string;
  vars?: StudioTemplateVars;
  /** Optional brand design system id (e.g. 'spotify') applied after generation. */
  designSystem?: string;
}

export interface ScaffoldProjectResult {
  projectDir: string;
  files: string[];
}

export type ScaffoldResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export interface ScaffoldServiceDeps {
  /**
   * Trusted workspace roots, the same list the preview checks. Without it,
   * every generation is refused (fail closed).
   */
  trustedRoots?: () => string[];
}

type CoreGenerateOptions = {
  template: string;
  projectName: string;
  outputDir: string;
  variables: StudioTemplateVars;
  designSystem?: string;
};

type CoreGenerateResult = {
  success: boolean;
  projectPath: string;
  filesCreated: string[];
  warnings?: string[];
};

interface CoreTemplateEngine {
  generate(options: CoreGenerateOptions): Promise<CoreGenerateResult>;
}

interface CoreTemplateModule {
  getTemplateEngine(): CoreTemplateEngine;
}

export const STUDIO_TEMPLATES: TemplateCard[] = [
  {
    id: 'react-tailwind',
    label: 'React + Tailwind Studio',
    description: 'Styled Vite app with tokens, reusable components, and light/dark themes.',
    category: 'web',
  },
  {
    id: 'react-ts',
    label: 'React + TypeScript (bare)',
    description: 'Minimal Vite web app with React and TypeScript.',
    category: 'web',
  },
  {
    id: 'express-api',
    label: 'Express API',
    description: 'Node/Express API with a TypeScript structure.',
    category: 'api',
  },
  {
    id: 'node-cli',
    label: 'Node CLI',
    description: 'Node.js TypeScript CLI ready to compile.',
    category: 'cli',
  },
  {
    id: 'expo-rn',
    label: 'Expo / React Native',
    description: 'Mobile app with tabs, list/detail, light/dark theme, and sample network fetch.',
    category: 'mobile',
  },
];

const SUPPORTED_TEMPLATE_IDS = new Set<StudioTemplateId>(STUDIO_TEMPLATES.map((template) => template.id));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function projectNameFrom(targetDir: string, vars: StudioTemplateVars): string {
  const explicit = vars.projectName;
  return typeof explicit === 'string' && explicit.trim() ? explicit.trim() : basename(targetDir);
}

export class ScaffoldService {
  private enginePromise: Promise<CoreTemplateEngine | null> | null = null;

  constructor(private readonly deps: ScaffoldServiceDeps = {}) {}

  listTemplates(): TemplateCard[] {
    return STUDIO_TEMPLATES;
  }

  async scaffoldProject(input: ScaffoldProjectInput): Promise<ScaffoldResult<ScaffoldProjectResult>> {
    try {
      if (!SUPPORTED_TEMPLATE_IDS.has(input.template)) {
        return { ok: false, error: `Unsupported template: ${input.template}` };
      }
      // Refuse before any write, with the same trust rule as the preview.
      const destination = await resolveStudioDestination(input.targetDir, this.deps.trustedRoots);
      const targetDir = destination.projectDir;

      const engine = await this.getEngine();
      if (!engine) return { ok: false, error: 'Core TemplateEngine is unavailable' };

      const vars = input.vars ?? {};
      // The core engine builds the project directory as
      // `join(outputDir, projectName)`, so to land EXACTLY in `targetDir` the
      // directory name must be `basename(targetDir)` — not `vars.projectName`.
      // Otherwise a project whose chosen name differs from the target folder
      // (e.g. targetDir `/ws/my-app`, vars.projectName `app`) lands in `/ws/app`
      // instead of the folder the user picked. The user's chosen name still
      // drives interpolation (package.json name, README, …) via the variable.
      const dirName = basename(targetDir);
      const interpolationName = projectNameFrom(targetDir, vars);
      const result = await engine.generate({
        template: input.template,
        projectName: dirName,
        outputDir: destination.parentDir,
        variables: { ...vars, projectName: interpolationName },
        ...(input.designSystem ? { designSystem: input.designSystem } : {}),
      });
      if (!result.success) {
        return { ok: false, error: result.warnings?.join('\n') || 'Template generation failed' };
      }
      return {
        ok: true,
        data: {
          projectDir: result.projectPath,
          files: result.filesCreated,
        },
      };
    } catch (error) {
      if (error instanceof StudioDestinationError) {
        return { ok: false, error: error.message, code: error.code };
      }
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async getEngine(): Promise<CoreTemplateEngine | null> {
    this.enginePromise ??= loadCoreModule<CoreTemplateModule>('templates/project-scaffolding.js')
      .then((mod) => mod?.getTemplateEngine() ?? null)
      .catch(() => null);
    return this.enginePromise;
  }
}

export function listScaffoldTemplates(): TemplateCard[] {
  return STUDIO_TEMPLATES;
}

export function scaffoldProject(
  input: ScaffoldProjectInput,
  deps: ScaffoldServiceDeps = {},
): Promise<ScaffoldResult<ScaffoldProjectResult>> {
  return new ScaffoldService(deps).scaffoldProject(input);
}
