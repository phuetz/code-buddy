/**
 * Smart Snapshot System
 *
 * Enterprise-grade UI element referencing system.
 * Assigns numeric references [1], [2], [3] to interactive elements
 * instead of using brittle CSS selectors or coordinates.
 *
 * Features:
 * - Element detection via accessibility APIs or OCR
 * - Numeric reference assignment for AI agents
 * - Ephemeral snapshots (must refresh before each action sequence)
 * - Cross-platform support (Linux AT-SPI, macOS AX, Windows UIAutomation)
 * - Visual annotation rendering
 */

import { EventEmitter } from 'events';
import { execSync, exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { Point, Rect } from './types.js';
import {
  parseVisualRegions,
  regionSignature,
  type IconBox,
  type RawImage,
  type VisualRegion,
} from './visual-regions.js';
import { isVisualRegionsEnabled } from './grounding-prompts.js';

const execAsync = promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// Types
// ============================================================================

export type ElementRole =
  | 'button'
  | 'link'
  | 'text-field'
  | 'checkbox'
  | 'radio'
  | 'dropdown'
  | 'menu'
  | 'menu-item'
  | 'tab'
  | 'list-item'
  | 'slider'
  | 'tree'
  | 'tree-item'
  | 'image'
  | 'text'
  | 'container'
  | 'window'
  | 'unknown';

export interface UIElement {
  /** Numeric reference [1], [2], etc. */
  ref: number;
  /** Element role */
  role: ElementRole;
  /** Display name/label */
  name: string;
  /** Accessibility description */
  description?: string;
  /** Bounding rectangle */
  bounds: Rect;
  /** Center point for clicking */
  center: Point;
  /** Is element interactive */
  interactive: boolean;
  /** Is element focused */
  focused: boolean;
  /** Is element enabled */
  enabled: boolean;
  /** Is element visible */
  visible: boolean;
  /** Current value (for inputs) */
  value?: string;
  /** Placeholder text */
  placeholder?: string;
  /** Parent element ref */
  parent?: number;
  /** Child element refs */
  children?: number[];
  /** Raw accessibility attributes */
  attributes?: Record<string, unknown>;
  /** Stable UIA AutomationId — preferred key for re-resolving this element within an app version */
  automationId?: string;
  /** UIA RuntimeId joined as a dotted string — unique within the current session only */
  runtimeId?: string;
  /** Raw UIA ControlType ProgrammaticName, e.g. "ControlType.Button" (before role mapping) */
  controlType?: string;
  /** Native window class name — framework-detection hint (WinForms/WPF/Avalonia) */
  className?: string;
}

export interface Snapshot {
  /** True only for a complete, real accessibility enumeration. */
  accessibilityComplete?: boolean;
  /** Snapshot ID */
  id: string;
  /** Timestamp */
  timestamp: Date;
  /** Window/app name */
  source: string;
  /** All detected elements */
  elements: UIElement[];
  /** Element lookup by ref */
  elementMap: Map<number, UIElement>;
  /** Screen dimensions */
  screenSize: { width: number; height: number };
  /** Is snapshot still valid */
  valid: boolean;
  /** Time-to-live in ms */
  ttl: number;
}

export interface SnapshotOptions {
  /** Evidence mode excludes synthetic fallback controls and scopes AT-SPI. */
  evidence?: boolean;
  processId?: number;
  evidenceWindow?: { title: string; bounds: UIElement['bounds'] };
  /** Window title to capture (default: focused window) */
  window?: string;
  /** Only include interactive elements */
  interactiveOnly?: boolean;
  /** Maximum depth of element tree */
  maxDepth?: number;
  /** Filter by element roles */
  roles?: ElementRole[];
  /** Include hidden elements */
  includeHidden?: boolean;
  /** Time-to-live for snapshot (default: 5000ms) */
  ttl?: number;
}

export interface AnnotatedScreenshot {
  /** Base64 encoded image with annotations */
  image: string;
  /** Image format */
  format: 'png' | 'jpeg';
  /** Width */
  width: number;
  /** Height */
  height: number;
  /** Associated snapshot */
  snapshot: Snapshot;
}

export interface SmartSnapshotConfig {
  /** Preferred detection method */
  method: 'accessibility' | 'ocr' | 'hybrid';
  /** Default TTL for snapshots */
  defaultTtl: number;
  /** Maximum elements per snapshot */
  maxElements: number;
  /** Enable visual annotations */
  enableAnnotations: boolean;
  /** Annotation style */
  annotationStyle: {
    fontSize: number;
    backgroundColor: string;
    textColor: string;
    borderColor: string;
  };
}

export interface ScreenDiff {
  hasChanges: boolean;
  changedRegions: Rect[];
  newElements: UIElement[];
  removedElements: UIElement[];
  similarity: number;
}

const DEFAULT_CONFIG: SmartSnapshotConfig = {
  method: 'accessibility',
  defaultTtl: 5000,
  maxElements: 500,
  enableAnnotations: true,
  annotationStyle: {
    fontSize: 12,
    backgroundColor: '#FF6B6B',
    textColor: '#FFFFFF',
    borderColor: '#FF6B6B',
  },
};

/**
 * Profondeur par défaut du parcours AT-SPI sous Linux.
 *
 * L'ancienne limite (5, comptée depuis le nœud application) coupait les arbres
 * profonds : mesuré le 28/09/2026 sous Xvfb, une fenêtre Avalonia 12 place son
 * bouton « Valider » à la profondeur 6 (application → frame → Panel →
 * VisualLayerManager → ContentPresenter → StackPanel → bouton). Le snapshot
 * rendait les conteneurs et aucun contrôle, donc `click_button` échouait alors
 * que l'arbre d'accessibilité était complet.
 */
export const LINUX_ATSPI_DEFAULT_MAX_DEPTH = 16;

/**
 * Script Python (PyGObject/Atspi) qui énumère l'arbre d'accessibilité.
 * Le parcours s'arrête dès `maxElements` nœuds collectés : l'ancienne tranche
 * `[:100]` appliquée après coup laissait parcourir tout le bureau.
 */
export function buildLinuxAtspiScript(maxDepth: number, maxElements: number, options: Pick<SnapshotOptions, 'evidence' | 'processId' | 'evidenceWindow'> = {}): string {
  const depth = Number.isFinite(maxDepth) && maxDepth > 0 ? Math.floor(maxDepth) : LINUX_ATSPI_DEFAULT_MAX_DEPTH;
  const limit = Number.isFinite(maxElements) && maxElements > 0 ? Math.floor(maxElements) : 500;
  return `
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
import json

MAX_DEPTH = ${depth}
MAX_ELEMENTS = ${limit}
TARGET_PID = ${Number.isSafeInteger(options.processId) ? options.processId : 0}
TARGET_WINDOW = json.loads(${JSON.stringify(JSON.stringify(options.evidenceWindow ?? null))})
all_elements = []
complete = True

def get_elements(obj, depth=0):
    global complete
    if depth > MAX_DEPTH or len(all_elements) >= MAX_ELEMENTS:
        complete = False
        return

    try:
        role = Atspi.Accessible.get_role_name(obj)
        name = Atspi.Accessible.get_name(obj) or ""

        try:
            component = obj.get_component()
            if component:
                rect = component.get_extents(Atspi.CoordType.SCREEN)
                bounds = {"x": rect.x, "y": rect.y, "width": rect.width, "height": rect.height}
            else:
                bounds = {"x": 0, "y": 0, "width": 0, "height": 0}
        except:
            complete = False
            bounds = {"x": 0, "y": 0, "width": 0, "height": 0}

        state = {}
        value = None
        try:
            states = obj.get_state_set()
            state = {key: states.contains(getattr(Atspi.StateType, key.upper())) for key in ["enabled", "visible", "showing", "focused", "checked"]}
            if role in ["entry", "text", "password text"] and role != "password text":
                value = Atspi.Text.get_text(obj, 0, -1)
            elif role in ["combo box", "list box"]:
                selection = obj.get_selection_iface()
                if selection and selection.get_n_selected_children() == 1:
                    value = selection.get_selected_child(0).get_name()
        except:
            pass
        all_elements.append({
            "role": role,
            "name": name,
            "bounds": bounds,
            "state": state,
            "value": value
        })

        for i in range(obj.get_child_count()):
            if len(all_elements) >= MAX_ELEMENTS:
                break
            get_elements(obj.get_child_at_index(i), depth + 1)
    except:
        complete = False
        pass

desktop = Atspi.get_desktop(0)
window_roots = []
for i in range(desktop.get_child_count()):
    if len(all_elements) >= MAX_ELEMENTS:
        break
    app = desktop.get_child_at_index(i)
    if TARGET_PID:
        try:
            if app.get_process_id() != TARGET_PID: continue
        except:
            complete = False
            continue
    if TARGET_WINDOW:
        try:
            for j in range(app.get_child_count()):
                root = app.get_child_at_index(j)
                if Atspi.Accessible.get_name(root) != TARGET_WINDOW["title"]: continue
                if Atspi.Accessible.get_role_name(root) not in ["frame", "window", "dialog"]: continue
                rect = root.get_component().get_extents(Atspi.CoordType.SCREEN)
                bounds = {"x": rect.x, "y": rect.y, "width": rect.width, "height": rect.height}
                if bounds == TARGET_WINDOW["bounds"]: window_roots.append(root)
        except:
            complete = False
    else:
        get_elements(app)

if TARGET_WINDOW:
    if len(window_roots) == 1:
        get_elements(window_roots[0])
    else:
        complete = False

print(json.dumps({"elements": all_elements, "complete": complete and 0 < len(all_elements) < MAX_ELEMENTS} if ${options.evidence ? 'True' : 'False'} else all_elements))
`;
}

// ============================================================================
// Smart Snapshot Manager
// ============================================================================

export class SmartSnapshotManager extends EventEmitter {
  private accessibilityComplete = false;
  private config: SmartSnapshotConfig;
  private currentSnapshot: Snapshot | null = null;
  private snapshotCache: Map<string, Snapshot> = new Map();
  private static readonly MAX_CACHE_SIZE = 20;
  private nextRef: number = 1;
  /** Cached python interpreter that has the Atspi GI binding (`''` = none found, `null` = not yet probed). */
  private atspiPython: string | null = null;
  /**
   * Dernières régions visuelles numérotées et la capture qui les a produites.
   * Elles survivent au TTL du snapshot (5 s, plus court qu'un appel au modèle)
   * pendant `VISUAL_REGION_TTL_MS` : c'est le garde de signature, au moment du
   * clic, qui vérifie que l'écran n'a pas changé à cet endroit.
   */
  private visualRegionCache: {
    captureId: string;
    expiresAt: number;
    width: number;
    height: number;
    elements: Map<number, UIElement>;
  } | null = null;
  static readonly VISUAL_REGION_TTL_MS = 60_000;

  constructor(config: Partial<SmartSnapshotConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  private async runPowerShellEncoded(
    script: string,
    options: { executable?: string; timeout?: number } = {}
  ): Promise<string> {
    const executable = options.executable ?? 'powershell.exe';
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execAsync(
      `${executable} -NoProfile -EncodedCommand ${encoded}`,
      { timeout: options.timeout ?? 15000 }
    );
    return stdout.trim();
  }

  // ============================================================================
  // Main API
  // ============================================================================

  /**
   * Take a snapshot of the current screen/window
   */
  async takeSnapshot(options: SnapshotOptions = {}): Promise<Snapshot> {
    this.accessibilityComplete = false;
    // Don't reset nextRef — continuous counter for globally unique refs

    const elements: UIElement[] = [];
    const ttl = options.ttl ?? this.config.defaultTtl;

    try {
      // Detect elements based on method
      switch (this.config.method) {
        case 'accessibility':
          elements.push(...await this.detectAccessibilityElements(options));
          break;
        case 'ocr':
          elements.push(...await this.detectOCRElements(options));
          break;
        case 'hybrid':
          elements.push(...await this.detectAccessibilityElements(options));
          elements.push(...await this.detectOCRElements(options));
          break;
      }

      if (options.evidence) {
        for (let i = elements.length - 1; i >= 0; i--) {
          if (elements[i]?.attributes?.source === 'mock') elements.splice(i, 1);
        }
      }

      // Arbre d'accessibilité vide (Avalonia 11, Canvas, Skia…) : découper la
      // capture en régions numérotées plutôt que de laisser le modèle deviner des
      // pixels. Inactif sans drapeau (voir isVisualRegionsEnabled).
      if (
        this.config.method !== 'ocr' &&
        isVisualRegionsEnabled() &&
        !elements.some((e) => e.interactive && e.visible && e.bounds.width > 0 && e.bounds.height > 0)
      ) {
        elements.push(...await this.detectVisualRegionElements());
      }

      // Filter elements
      const filtered = this.filterElements(options.evidence ? elements.filter(e => e.attributes?.source !== 'mock') : elements, options);

      // Build element map
      const elementMap = new Map<number, UIElement>();
      for (const elem of filtered) {
        elementMap.set(elem.ref, elem);
      }

      // Get screen size
      const screenSize = await this.getScreenSize();

      // Create snapshot
      const snapshot: Snapshot = {
        accessibilityComplete: this.accessibilityComplete,
        id: `snap-${Date.now()}`,
        timestamp: new Date(),
        source: options.window || 'focused',
        elements: filtered,
        elementMap,
        screenSize,
        valid: true,
        ttl,
      };

      // Invalidate after TTL
      setTimeout(() => {
        snapshot.valid = false;
        this.emit('snapshot-expired', { id: snapshot.id });
      }, ttl);

      // Store snapshot in LRU cache
      this.currentSnapshot = snapshot;
      this.snapshotCache.set(snapshot.id, snapshot);

      // Evict oldest entry when limit exceeded
      if (this.snapshotCache.size > SmartSnapshotManager.MAX_CACHE_SIZE) {
        const oldestKey = this.snapshotCache.keys().next().value;
        if (oldestKey) {
          this.snapshotCache.delete(oldestKey);
        }
      }

      this.emit('snapshot-taken', { snapshot });
      logger.info('Snapshot taken', {
        id: snapshot.id,
        elements: filtered.length,
        source: snapshot.source,
      });

      return snapshot;
    } catch (error) {
      logger.error('Failed to take snapshot', { error });
      throw error;
    }
  }

  /**
   * Get the next available ref number.
   * Allows external modules (e.g. browser-automation) to share the global ref space
   * so desktop and browser refs never collide.
   */
  getNextRef(): number {
    return this.nextRef++;
  }

  /**
   * Inject browser-sourced elements into the current snapshot.
   * This allows unified ref lookup across desktop and browser elements.
   */
  injectBrowserElements(elements: UIElement[], source: string = 'browser-accessibility'): void {
    if (!this.currentSnapshot?.valid) {
      logger.warn('Cannot inject browser elements: no valid snapshot');
      return;
    }

    for (const elem of elements) {
      // Tag element with browser source
      elem.attributes = { ...elem.attributes, source };
      this.currentSnapshot.elements.push(elem);
      this.currentSnapshot.elementMap.set(elem.ref, elem);
    }

    logger.debug('Injected browser elements into desktop snapshot', {
      count: elements.length,
      source,
    });
  }

  /**
   * Get element by reference number
   */
  getElement(ref: number): UIElement | undefined {
    const region = this.getVisualRegionElement(ref);
    if (!this.currentSnapshot?.valid) {
      if (region) return region;
      logger.warn('Snapshot expired or not available');
      return undefined;
    }
    return this.currentSnapshot.elementMap.get(ref) ?? region;
  }

  // ============================================================================
  // Régions visuelles numérotées (arbre d'accessibilité vide)
  // ============================================================================

  /** Région visuelle encore valide pour ce numéro, sinon undefined. */
  getVisualRegionElement(ref: number): UIElement | undefined {
    const cache = this.visualRegionCache;
    if (!cache || Date.now() > cache.expiresAt) return undefined;
    return cache.elements.get(ref);
  }

  /** Taille de la capture qui a produit les régions en cours. */
  getVisualRegionCapture(): { captureId: string; width: number; height: number } | null {
    const cache = this.visualRegionCache;
    if (!cache || Date.now() > cache.expiresAt) return null;
    return { captureId: cache.captureId, width: cache.width, height: cache.height };
  }

  /**
   * Ajoute les régions visuelles au snapshot courant (ou en crée un) quand elles
   * n'y sont pas déjà. Rend les éléments ajoutés.
   */
  async addVisualRegionsToSnapshot(): Promise<UIElement[]> {
    const current = this.currentSnapshot?.valid ? this.currentSnapshot : null;
    if (current?.elements.some((e) => e.attributes?.source === 'visual-region')) return [];
    const added = await this.detectVisualRegionElements();
    if (added.length === 0) return [];
    if (current) {
      for (const e of added) {
        current.elements.push(e);
        current.elementMap.set(e.ref, e);
      }
      return added;
    }
    const screenSize = await this.getScreenSize();
    const snapshot: Snapshot = {
      id: `snap-${Date.now()}`,
      timestamp: new Date(),
      source: 'visual-regions',
      elements: added,
      elementMap: new Map(added.map((e) => [e.ref, e])),
      screenSize,
      valid: true,
      ttl: this.config.defaultTtl,
    };
    setTimeout(() => {
      snapshot.valid = false;
    }, snapshot.ttl);
    this.currentSnapshot = snapshot;
    return added;
  }

  /**
   * Capture l'écran et le découpe en régions numérotées (OCR ×3 + contours, et
   * OmniParser seulement si `OMNIPARSER_API_URL` est configuré — client HTTP
   * d'un serveur séparé, jamais embarqué : licence AGPL-3.0).
   */
  async detectVisualRegionElements(): Promise<UIElement[]> {
    try {
      const { ScreenshotTool } = await import('../tools/screenshot-tool.js');
      const screenshotTool = new ScreenshotTool();
      const capture = await screenshotTool.capture({ fullscreen: true, format: 'png' });
      const capturePath = (capture.data as { path?: string } | undefined)?.path;
      if (!capture.success || !capturePath) {
        logger.debug('Visual regions skipped: screenshot capture failed');
        return [];
      }

      let omniParserElements: IconBox[] | undefined;
      if (process.env.OMNIPARSER_API_URL) {
        try {
          const sharp = (await import('sharp')).default;
          const meta = await sharp(capturePath).metadata();
          const { OmniParserRunner } = await import('./omniparser-runner.js');
          const b64 = fs.readFileSync(capturePath).toString('base64');
          const parsed = await new OmniParserRunner().parseScreen(b64, { width: meta.width, height: meta.height });
          omniParserElements = parsed.elements
            .filter((e) => !e.normalized && e.interactable)
            .map((e) => ({
              x: e.bbox[0],
              y: e.bbox[1],
              width: Math.max(1, e.bbox[2] - e.bbox[0]),
              height: Math.max(1, e.bbox[3] - e.bbox[1]),
              label: e.content,
              source: 'omniparser' as const,
            }));
        } catch (err) {
          logger.debug('Visual regions: OmniParser unavailable', { error: String(err) });
        }
      }

      const parsed = await parseVisualRegions(capturePath, { omniParserElements });
      const captureId = `capture-${Date.now()}`;
      const elements = parsed.regions.map((r) => this.visualRegionToElement(r, parsed.raw, captureId, parsed.detectors));
      this.visualRegionCache = {
        captureId,
        expiresAt: Date.now() + SmartSnapshotManager.VISUAL_REGION_TTL_MS,
        width: parsed.width,
        height: parsed.height,
        elements: new Map(elements.map((e) => [e.ref, e])),
      };
      logger.info('Visual regions detected', { count: elements.length, detectors: parsed.detectors });
      return elements;
    } catch (err) {
      logger.debug('Visual regions detection failed', { error: String(err) });
      return [];
    }
  }

  private visualRegionToElement(r: VisualRegion, raw: RawImage, captureId: string, detectors: string[]): UIElement {
    const role: ElementRole = r.kind === 'text' ? 'text' : 'button';
    return {
      ref: this.nextRef++,
      role,
      name: r.label,
      bounds: { ...r.bounds },
      center: { ...r.center },
      interactive: true,
      focused: false,
      enabled: true,
      visible: true,
      attributes: {
        source: 'visual-region',
        regionId: r.id,
        regionKind: r.kind,
        detector: r.source,
        detectors,
        captureId,
        captureWidth: raw.width,
        captureHeight: raw.height,
        signature: regionSignature(raw, r.bounds),
        ...(r.confidence !== undefined ? { confidence: r.confidence } : {}),
      },
    };
  }

  /**
   * Get current snapshot
   */
  getCurrentSnapshot(): Snapshot | null {
    if (!this.currentSnapshot?.valid) {
      return null;
    }
    return this.currentSnapshot;
  }

  /**
   * Get a snapshot by ID from the cache
   */
  getSnapshotById(id: string): Snapshot | undefined {
    return this.snapshotCache.get(id);
  }

  /**
   * Find elements matching criteria
   */
  findElements(criteria: {
    role?: ElementRole | ElementRole[];
    name?: string | RegExp;
    interactive?: boolean;
    visible?: boolean;
  }): UIElement[] {
    if (!this.currentSnapshot?.valid) {
      return [];
    }

    return this.currentSnapshot.elements.filter(elem => {
      if (criteria.role) {
        const roles = Array.isArray(criteria.role) ? criteria.role : [criteria.role];
        if (!roles.includes(elem.role)) return false;
      }
      if (criteria.name) {
        if (criteria.name instanceof RegExp) {
          if (!criteria.name.test(elem.name)) return false;
        } else {
          if (!elem.name.toLowerCase().includes(criteria.name.toLowerCase())) return false;
        }
      }
      if (criteria.interactive !== undefined && elem.interactive !== criteria.interactive) {
        return false;
      }
      if (criteria.visible !== undefined && elem.visible !== criteria.visible) {
        return false;
      }
      return true;
    });
  }

  /**
   * Generate text representation for AI
   */
  toTextRepresentation(snapshot?: Snapshot): string {
    const snap = snapshot || this.currentSnapshot;
    if (!snap?.valid) {
      return 'No valid snapshot available. Take a new snapshot first.';
    }

    const lines: string[] = [
      `# UI Snapshot (${snap.id})`,
      `Source: ${snap.source}`,
      `Elements: ${snap.elements.length}`,
      `Valid until: ${new Date(snap.timestamp.getTime() + snap.ttl).toISOString()}`,
      '',
      '## Interactive Elements',
      '',
    ];

    // Group by role
    const byRole = new Map<ElementRole, UIElement[]>();
    for (const elem of snap.elements) {
      if (!elem.interactive) continue;
      const existing = byRole.get(elem.role) || [];
      existing.push(elem);
      byRole.set(elem.role, existing);
    }

    for (const [role, elements] of byRole) {
      lines.push(`### ${role.charAt(0).toUpperCase() + role.slice(1)}s`);
      for (const elem of elements) {
        const valueStr = elem.value ? ` = "${elem.value}"` : '';
        const focusStr = elem.focused ? ' (focused)' : '';
        const disabledStr = !elem.enabled ? ' (disabled)' : '';
        const regionStr = elem.attributes?.source === 'visual-region'
          ? `${elem.name ? '' : '(no text)'} center=(${elem.center.x},${elem.center.y})`
          : '';
        lines.push(`  [${elem.ref}] ${elem.name}${regionStr}${valueStr}${focusStr}${disabledStr}`);
      }
      lines.push('');
    }

    if (snap.elements.some((e) => e.attributes?.source === 'visual-region')) {
      lines.push(
        'Note: the accessibility tree is empty, so these are numbered regions cut from a screenshot ' +
          '(OCR text boxes + detected controls). Pick a number and use click with that ref: it targets ' +
          'the region center, only if the screen has not changed there since the capture.',
      );
    }

    return lines.join('\n');
  }

  /**
   * Compare this snapshot to a previous one and return differences
   */
  compareTo(previous: Snapshot): ScreenDiff {
    const current = this.currentSnapshot;
    if (!current) {
      return { hasChanges: false, changedRegions: [], newElements: [], removedElements: [], similarity: 0 };
    }

    const prevRefs = new Set(previous.elements.map(e => e.name + ':' + e.role));
    const currRefs = new Set(current.elements.map(e => e.name + ':' + e.role));

    const newElements = current.elements.filter(e => !prevRefs.has(e.name + ':' + e.role));
    const removedElements = previous.elements.filter(e => !currRefs.has(e.name + ':' + e.role));

    // Compute changed regions from moved/resized elements
    const changedRegions: Rect[] = [];
    for (const curr of current.elements) {
      const prev = previous.elements.find(p => p.name === curr.name && p.role === curr.role);
      if (prev && (prev.bounds.x !== curr.bounds.x || prev.bounds.y !== curr.bounds.y ||
          prev.bounds.width !== curr.bounds.width || prev.bounds.height !== curr.bounds.height)) {
        changedRegions.push(curr.bounds);
      }
    }

    const totalUnique = new Set([...prevRefs, ...currRefs]).size;
    const intersection = previous.elements.filter(e => currRefs.has(e.name + ':' + e.role)).length;
    const similarity = totalUnique > 0 ? intersection / totalUnique : 1;

    return {
      hasChanges: newElements.length > 0 || removedElements.length > 0 || changedRegions.length > 0,
      changedRegions,
      newElements,
      removedElements,
      similarity,
    };
  }

  /**
   * Generate annotated screenshot with ref badges overlaid on each element
   */
  async toAnnotatedScreenshot(
    opts: { interactiveOnly?: boolean; crop?: boolean } = {},
  ): Promise<AnnotatedScreenshot | null> {
    if (!this.currentSnapshot?.valid) {
      return null;
    }

    try {
      // Capture a screenshot first
      const { ScreenshotTool } = await import('../tools/screenshot-tool.js');
      const screenshotTool = new ScreenshotTool();
      const captureResult = await screenshotTool.capture({ fullscreen: true, format: 'png' });

      const captureData = captureResult.data as Record<string, unknown> | undefined;
      if (!captureResult.success || !captureData?.path) {
        logger.warn('Failed to capture screenshot for annotation');
        return null;
      }

      const screenshotPath: string = captureData.path as string;
      // Set-of-marks grounding needs a LEGIBLE image: badge only interactive elements
      // (a full snapshot can be 80+ overlapping badges) and optionally crop to the
      // window content region so a vision model isn't handed the whole desktop.
      const allElements = this.currentSnapshot.elements;
      const badgeElements = opts.interactiveOnly
        ? allElements.filter((e) => e.interactive)
        : allElements;
      const cropRegion = opts.crop
        ? this.computeContentBounds(
            allElements,
            24,
            this.currentSnapshot.screenSize.width,
            this.currentSnapshot.screenSize.height,
          )
        : null;

      // Try sharp first for compositing ref badges
      try {
        const annotatedResult = await this.annotateWithSharp(screenshotPath, badgeElements, cropRegion);
        if (annotatedResult) return annotatedResult;
      } catch (err) {
        logger.debug('sharp annotation failed, trying ffmpeg fallback', { error: err });
      }

      // Fallback: ffmpeg drawtext filter (no crop; badges only)
      try {
        const annotatedResult = await this.annotateWithFFmpeg(screenshotPath, badgeElements);
        if (annotatedResult) return annotatedResult;
      } catch (err) {
        logger.debug('ffmpeg annotation also failed', { error: err });
      }

      // Last resort: return un-annotated screenshot
      const { readFileSync } = await import('fs');
      const buf = readFileSync(screenshotPath);
      return {
        image: buf.toString('base64'),
        format: 'png',
        width: this.currentSnapshot.screenSize.width,
        height: this.currentSnapshot.screenSize.height,
        snapshot: this.currentSnapshot,
      };
    } catch (error) {
      logger.error('Annotated screenshot generation failed', { error });
      return null;
    }
  }

  /**
   * Bounding box (with padding, clamped to the screen) that encloses every visible
   * element — used to crop the annotated screenshot to the window content region so
   * set-of-marks grounding isn't handed the whole desktop. Returns null when there
   * is nothing visible to enclose.
   */
  private computeContentBounds(
    elements: UIElement[],
    pad: number,
    imgWidth: number,
    imgHeight: number,
  ): { left: number; top: number; width: number; height: number } | null {
    const visible = elements.filter((e) => e.visible && e.bounds.width > 0 && e.bounds.height > 0);
    if (visible.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const e of visible) {
      minX = Math.min(minX, e.bounds.x);
      minY = Math.min(minY, e.bounds.y);
      maxX = Math.max(maxX, e.bounds.x + e.bounds.width);
      maxY = Math.max(maxY, e.bounds.y + e.bounds.height);
    }
    const left = Math.max(0, Math.floor(minX - pad));
    const top = Math.max(0, Math.floor(minY - pad));
    const width = Math.min(imgWidth - left, Math.ceil(maxX - minX + pad * 2));
    const height = Math.min(imgHeight - top, Math.ceil(maxY - minY + pad * 2));
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  }

  private async annotateWithSharp(
    screenshotPath: string,
    elements: UIElement[],
    cropRegion: { left: number; top: number; width: number; height: number } | null = null,
  ): Promise<AnnotatedScreenshot | null> {
    const sharp = (await import('sharp')).default;
    const image = sharp(screenshotPath);
    const metadata = await image.metadata();
    const imgWidth = metadata.width || 1920;
    const imgHeight = metadata.height || 1080;

    // Build SVG overlay with ref badges
    const badgeSize = 20;
    const svgParts: string[] = [];
    svgParts.push(`<svg width="${imgWidth}" height="${imgHeight}" xmlns="http://www.w3.org/2000/svg">`);

    for (const elem of elements) {
      if (!elem.visible || elem.bounds.width === 0) continue;
      const bx = Math.max(0, Math.min(elem.bounds.x, imgWidth - badgeSize));
      const by = Math.max(0, Math.min(elem.bounds.y, imgHeight - badgeSize));
      const textLen = String(elem.ref).length;
      const pillWidth = Math.max(badgeSize, 10 + textLen * 8);

      svgParts.push(
        `<rect x="${bx}" y="${by}" width="${pillWidth}" height="${badgeSize}" rx="4" fill="#FF6B6B"/>`,
        `<text x="${bx + pillWidth / 2}" y="${by + 15}" font-size="13" font-family="monospace" fill="white" text-anchor="middle">${elem.ref}</text>`
      );
    }

    svgParts.push('</svg>');
    const svgOverlay = Buffer.from(svgParts.join('\n'));

    const composited = await image
      .composite([{ input: svgOverlay, top: 0, left: 0 }])
      .png()
      .toBuffer();

    // Optional crop to the content region (second pass so order is unambiguous).
    if (cropRegion) {
      const left = Math.max(0, Math.min(cropRegion.left, imgWidth - 1));
      const top = Math.max(0, Math.min(cropRegion.top, imgHeight - 1));
      const width = Math.min(cropRegion.width, imgWidth - left);
      const height = Math.min(cropRegion.height, imgHeight - top);
      if (width > 0 && height > 0) {
        const cropped = await sharp(composited).extract({ left, top, width, height }).png().toBuffer();
        return {
          image: cropped.toString('base64'),
          format: 'png',
          width,
          height,
          snapshot: this.currentSnapshot!,
        };
      }
    }

    return {
      image: composited.toString('base64'),
      format: 'png',
      width: imgWidth,
      height: imgHeight,
      snapshot: this.currentSnapshot!,
    };
  }

  private async annotateWithFFmpeg(
    screenshotPath: string,
    elements: UIElement[]
  ): Promise<AnnotatedScreenshot | null> {
    const { mkdtempSync, readFileSync, unlinkSync } = await import('fs');
    const { join } = await import('path');
    const { tmpdir } = await import('os');
    const tmpDir = mkdtempSync(join(tmpdir(), 'cb-annotate-'));
    const outputPath = join(tmpDir, 'annotated.png');

    // Build drawtext filter chain
    const filters = elements
      .filter(e => e.visible && e.bounds.width > 0)
      .slice(0, 50) // Limit filter complexity
      .map(e => {
        const bx = Math.max(0, e.bounds.x);
        const by = Math.max(0, e.bounds.y);
        return `drawtext=text='[${e.ref}]':x=${bx}:y=${by}:fontsize=14:fontcolor=white:box=1:boxcolor=#FF6B6B@0.9:boxborderw=3`;
      })
      .join(',');

    if (!filters) return null;

    try {
      await execAsync(
        `ffmpeg -y -i "${screenshotPath}" -vf "${filters}" "${outputPath}"`,
        { timeout: 15000 }
      );

      const buf = readFileSync(outputPath);
      try { unlinkSync(outputPath); } catch (_e) { /* ignore */ }
      try { const { rmdirSync } = await import('fs'); rmdirSync(tmpDir); } catch (_e) { /* ignore */ }

      return {
        image: buf.toString('base64'),
        format: 'png',
        width: this.currentSnapshot!.screenSize.width,
        height: this.currentSnapshot!.screenSize.height,
        snapshot: this.currentSnapshot!,
      };
    } catch (_err) {
      try { const { rmSync } = await import('fs'); rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
      return null;
    }
  }

  // ============================================================================
  // Element Detection - Accessibility APIs
  // ============================================================================

  private async detectAccessibilityElements(options: SnapshotOptions): Promise<UIElement[]> {
    const platform = process.platform;

    switch (platform) {
      case 'darwin':
        return this.detectMacOSElements(options);
      case 'linux':
        return this.detectLinuxElements(options);
      case 'win32':
        return this.detectWindowsElements(options);
      default:
        logger.warn(`Accessibility not supported on ${platform}`);
        return [];
    }
  }

  private async detectMacOSElements(_options: SnapshotOptions): Promise<UIElement[]> {
    const elements: UIElement[] = [];

    try {
      // This is a simplified version - real implementation would need
      // proper AppleScript output parsing
      const output = execSync(
        `osascript -e 'tell application "System Events" to get name of every UI element of window 1 of (first application process whose frontmost is true)' 2>/dev/null`,
        { encoding: 'utf-8', timeout: 10000 }
      );

      const names = output.split(', ').filter(n => n.trim());
      for (const name of names.slice(0, this.config.maxElements)) {
        elements.push(this.createMockElement(name, this.nextRef++));
      }
    } catch (error) {
      logger.debug('macOS accessibility detection failed', { error });
      // Return mock elements for testing
      elements.push(...this.getMockElements());
    }

    return elements;
  }

  /**
   * Detect if running inside WSL2
   */
  private isWSL(): boolean {
    if (process.platform !== 'linux') {
      return false;
    }
    try {
      const release = execSync('uname -r', { encoding: 'utf-8' });
      return /microsoft|wsl/i.test(release);
    } catch (_err) {
      return false;
    }
  }

  private async detectLinuxElements(options: SnapshotOptions): Promise<UIElement[]> {
    // WSL2: use PowerShell UIAutomation for real Windows desktop elements
    if (this.isWSL()) {
      try {
        const wslElements = await this.detectWSLElements(options);
        if (wslElements.length > 0) {
          return wslElements;
        }
      } catch (err) {
        logger.debug('WSL2 PowerShell UIAutomation failed, trying AT-SPI', { error: err });
      }
    }

    // Native Linux: try AT-SPI
    return this.detectLinuxATSPIElements(options);
  }

  private ensureBridgeCompiled(wsl: boolean = false): string {
    const srcPath = path.join(__dirname, 'CodeBuddyDesktopBridge.cs');
    const exePath = path.join(__dirname, 'CodeBuddyDesktopBridge.exe');

    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true' || !!process.env.JEST_WORKER_ID) {
      return ''; // Test mode, skip compiling
    }

    try {
      let needsCompile = false;
      if (!fs.existsSync(exePath)) {
        needsCompile = true;
      } else {
        const srcStat = fs.statSync(srcPath);
        const exeStat = fs.statSync(exePath);
        if (srcStat.mtime > exeStat.mtime) {
          needsCompile = true;
        }
      }

      if (needsCompile) {
        logger.info('Compiling CodeBuddyDesktopBridge for SmartSnapshotManager...');
        const cscPath = wsl
          ? '/mnt/c/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
          : 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

        let winSrcPath = srcPath;
        let winExePath = exePath;
        if (wsl) {
          winSrcPath = execSync(`wslpath -w "${srcPath}"`, { encoding: 'utf8' }).trim();
          winExePath = execSync(`wslpath -w "${exePath}"`, { encoding: 'utf8' }).trim();
        }

        const cmd = `"${cscPath}" /r:"System.dll" /r:"System.Drawing.dll" /r:"System.Windows.Forms.dll" /r:"System.Web.Extensions.dll" /r:"C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\UIAutomationClient.dll" /r:"C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\UIAutomationTypes.dll" /r:"C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\WindowsBase.dll" /out:"${winExePath}" "${winSrcPath}"`;
        execSync(cmd, { stdio: 'ignore' });
        logger.info('CodeBuddyDesktopBridge compiled successfully.');
      }
      return exePath;
    } catch (err) {
      logger.warn('Failed to compile CodeBuddyDesktopBridge in SmartSnapshotManager, using legacy PowerShell fallback:', { error: err });
      return '';
    }
  }

  /**
   * Detect elements on WSL2 via PowerShell UIAutomation (same script as detectWindowsElements)
   */
  private async detectWSLElements(_options: SnapshotOptions): Promise<UIElement[]> {
    const elements: UIElement[] = [];
    const maxDepth = _options.maxDepth ?? 5;

    try {
      const exePath = this.ensureBridgeCompiled(true);
      let stdout = '';

      if (exePath && fs.existsSync(exePath)) {
        try {
          const winExePath = execSync(`wslpath -w "${exePath}"`, { encoding: 'utf8' }).trim();
          const { stdout: bridgeOut } = await execAsync(`powershell.exe -NoProfile -NonInteractive -Command "& \\"${winExePath}\\" get_uia_tree ${maxDepth}"`, { timeout: 15000 });
          stdout = bridgeOut.trim();
        } catch (err) {
          logger.warn('Failed to query C# bridge for WSL snapshot, falling back to legacy PowerShell:', { error: err });
          stdout = '';
        }
      }

      if (!stdout) {
        // Check powershell.exe is available
        execSync('which powershell.exe', { stdio: 'ignore' });

        const script = `
Add-Type -AssemblyName UIAutomationClient
$automation = [System.Windows.Automation.AutomationElement]::RootElement
$condition = [System.Windows.Automation.Condition]::TrueCondition
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Get-Elements($element, $depth) {
    if ($depth -gt 5) { return @() }
    $results = @()

    try {
        $name = $element.Current.Name
        $role = $element.Current.ControlType.ProgrammaticName
        $rect = $element.Current.BoundingRectangle

        $results += @{
            name = $name
            role = $role
            automationId = $element.Current.AutomationId
            className = $element.Current.ClassName
            runtimeId = (($element.GetRuntimeId()) -join '.')
            x = [int]$rect.X
            y = [int]$rect.Y
            width = [int]$rect.Width
            height = [int]$rect.Height
            focused = $element.Current.HasKeyboardFocus
            enabled = $element.Current.IsEnabled
        }

        $child = $walker.GetFirstChild($element)
        while ($child -ne $null) {
            $results += Get-Elements $child ($depth + 1)
            $child = $walker.GetNextSibling($child)
        }
    } catch [System.Exception] { $_ | Out-Null }

    return $results
}

$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($focused) {
    $parent = $walker.GetParent($focused)
    while ($parent -ne $null -and $parent.Current.ControlType.ProgrammaticName -ne "ControlType.Window") {
        $parent = $walker.GetParent($parent)
    }
    if ($parent) {
        Get-Elements $parent 0 | ConvertTo-Json -Depth 10
    }
}
        `;

        stdout = await this.runPowerShellEncoded(script, {
          executable: 'powershell.exe',
          timeout: 15000,
        });
      }

      const parsed = JSON.parse(stdout);
      const items = Array.isArray(parsed) ? parsed : [parsed];

      for (const item of items.slice(0, this.config.maxElements)) {
        const role = this.mapWindowsRole(item.role, item);
        elements.push({
          ref: this.nextRef++,
          role,
          name: item.name || 'Unknown',
          bounds: { x: item.x, y: item.y, width: item.width, height: item.height },
          center: {
            x: item.x + item.width / 2,
            y: item.y + item.height / 2,
          },
          interactive: this.isInteractiveRole(role),
          focused: Boolean(item.focused),
          enabled: item.enabled !== false,
          visible: item.width > 0 && item.height > 0,
          controlType: typeof item.role === 'string' ? item.role : undefined,
          automationId: item.automationId || undefined,
          runtimeId: item.runtimeId || undefined,
          className: item.className || undefined,
        });
      }
    } catch (error) {
      logger.debug('WSL elements detection failed', { error });
      elements.push(...this.getMockElements());
    }

    return elements;
  }

  /**
   * Resolve a python3 interpreter that actually has the Atspi GObject-Introspection
   * binding. `python3` on PATH is frequently a conda/pyenv interpreter that lacks the
   * system `gi`/Atspi typelib (PyGObject is installed against the system python), so a
   * bare `python3 -c "import gi"` silently fails and the snapshot falls back to mock
   * elements. We probe a small candidate list once and cache the winner.
   * Returns '' when no interpreter has the binding.
   */
  private resolveAtspiPython(): string {
    if (this.atspiPython !== null) {
      return this.atspiPython;
    }

    const candidates = [
      process.env.CODEBUDDY_ATSPI_PYTHON,
      'python3',
      '/usr/bin/python3',
      'python',
    ].filter((c): c is string => typeof c === 'string' && c.length > 0);

    // Probe the *exact* requirement — a python can have `gi` yet lack the Atspi typelib.
    const probe = `import gi; gi.require_version('Atspi','2.0'); from gi.repository import Atspi; print('OK')`;
    let transientFailure = false;
    for (const candidate of candidates) {
      try {
        const out = execSync(`${candidate} -c "${probe}" 2>/dev/null`, {
          encoding: 'utf-8',
          timeout: 5000,
        }).trim();
        if (out.includes('OK')) {
          this.atspiPython = candidate;
          return candidate;
        }
      } catch (err) {
        // Distinguish a transient timeout/kill (machine under load) from a genuine
        // missing interpreter/binding. A timeout must NOT poison the cache, or a
        // single slow probe would silently downgrade every later snapshot to mock
        // until the process restarts.
        const e = err as { signal?: string; code?: string };
        if (e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT') transientFailure = true;
      }
    }

    if (transientFailure) {
      // Leave the cache unset (null) so the next snapshot re-probes once load clears.
      return '';
    }
    // Every candidate cleanly failed (absent/binding missing) — cache to avoid
    // re-probing 3 interpreters on every snapshot.
    this.atspiPython = '';
    return '';
  }

  /**
   * Detect elements on native Linux via AT-SPI
   */
  private async detectLinuxATSPIElements(_options: SnapshotOptions): Promise<UIElement[]> {
    const elements: UIElement[] = [];

    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      logger.warn(
        'AT-SPI skipped: no DISPLAY/WAYLAND_DISPLAY (honest no-op, not a session scrape)',
      );
      return elements;
    }

    const python = this.resolveAtspiPython();
    if (!python) {
      logger.warn(
        'AT-SPI element enumeration unavailable: no python3 interpreter with the gi/Atspi binding found. ' +
          'Install python3-gi + gir1.2-atspi-2.0, or set CODEBUDDY_ATSPI_PYTHON to a python that has them. ' +
          'Falling back to mock UI elements (NOT a real snapshot).'
      );
      elements.push(...this.getMockElements());
      return elements;
    }

    try {
      // Use AT-SPI via python-atspi or accerciser
      // This requires libatspi and python3-atspi2 to be installed
      const maxDepth = _options.maxDepth ?? LINUX_ATSPI_DEFAULT_MAX_DEPTH;
      const script = buildLinuxAtspiScript(maxDepth, this.config.maxElements, _options);

      // Try to run the Python script. Pass it base64-encoded and decode inside the
      // interpreter — embedding a multi-line script (which itself contains quotes)
      // directly in a `-c '...'` shell argument breaks quoting and silently yields a
      // NameError, masking real AT-SPI output behind the mock fallback.
      try {
        const encoded = Buffer.from(script, 'utf-8').toString('base64');
        const runner = `import base64; exec(base64.b64decode("${encoded}").decode("utf-8"))`;
        const { stdout } = await execAsync(`${python} -c '${runner}' 2>/dev/null`, {
          timeout: 10000,
        });

        const parsed = JSON.parse(stdout);
        this.accessibilityComplete = _options.evidence === true && parsed.complete === true && parsed.elements?.length > 0;
        for (const item of (Array.isArray(parsed) ? parsed : parsed.elements)) {
          const role = this.mapRole(item.role);
          elements.push({
            ref: this.nextRef++,
            role,
            name: item.name || 'Unknown',
            bounds: item.bounds,
            center: {
              x: item.bounds.x + item.bounds.width / 2,
              y: item.bounds.y + item.bounds.height / 2,
            },
            interactive: this.isInteractiveRole(role),
            focused: item.state?.focused === true,
            enabled: item.state?.enabled !== false,
            visible: item.state?.showing !== false && item.state?.visible !== false && item.bounds.width > 0 && item.bounds.height > 0,
            value: typeof item.value === 'string' ? item.value : undefined,
            attributes: { source: 'accessibility', stateKnown: typeof item.state?.focused === 'boolean', ...(typeof item.state?.checked === 'boolean' ? { checked: item.state.checked } : {}) },
          });
        }
      } catch (_err) {
        // AT-SPI query/parse failed even though a gi-capable python was found.
        logger.warn('AT-SPI enumeration failed at query time; falling back to mock UI elements (NOT a real snapshot)', { error: _err });
        elements.push(...this.getMockElements());
      }
    } catch (error) {
      logger.warn('Linux accessibility detection failed; falling back to mock UI elements (NOT a real snapshot)', { error });
      elements.push(...this.getMockElements());
    }

    return elements;
  }

  private async detectWindowsElements(_options: SnapshotOptions): Promise<UIElement[]> {
    const elements: UIElement[] = [];
    const maxDepth = _options.maxDepth ?? 5;

    try {
      const exePath = this.ensureBridgeCompiled(false);
      let stdout = '';

      if (exePath && fs.existsSync(exePath)) {
        try {
          const { stdout: bridgeOut } = await execAsync(`"${exePath}" get_uia_tree ${maxDepth}`, { timeout: 15000 });
          stdout = bridgeOut.trim();
        } catch (err) {
          logger.warn('Failed to query C# bridge for snapshot, falling back to legacy PowerShell:', { error: err });
          stdout = '';
        }
      }

      if (!stdout) {
        // Use UIAutomation via PowerShell
        const script = `
Add-Type -AssemblyName UIAutomationClient
$automation = [System.Windows.Automation.AutomationElement]::RootElement
$condition = [System.Windows.Automation.Condition]::TrueCondition
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Get-Elements($element, $depth) {
    if ($depth -gt 5) { return @() }
    $results = @()

    try {
        $name = $element.Current.Name
        $role = $element.Current.ControlType.ProgrammaticName
        $rect = $element.Current.BoundingRectangle

        $results += @{
            name = $name
            role = $role
            automationId = $element.Current.AutomationId
            className = $element.Current.ClassName
            runtimeId = (($element.GetRuntimeId()) -join '.')
            x = [int]$rect.X
            y = [int]$rect.Y
            width = [int]$rect.Width
            height = [int]$rect.Height
            focused = $element.Current.HasKeyboardFocus
            enabled = $element.Current.IsEnabled
        }

        $child = $walker.GetFirstChild($element)
        while ($child -ne $null) {
            $results += Get-Elements $child ($depth + 1)
            $child = $walker.GetNextSibling($child)
        }
    } catch [System.Exception] { $_ | Out-Null }

    return $results
}

$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($focused) {
    $parent = $walker.GetParent($focused)
    while ($parent -ne $null -and $parent.Current.ControlType.ProgrammaticName -ne "ControlType.Window") {
        $parent = $walker.GetParent($parent)
    }
    if ($parent) {
        Get-Elements $parent 0 | ConvertTo-Json -Depth 10
    }
}
        `;

        stdout = await this.runPowerShellEncoded(script, {
          executable: 'powershell.exe',
          timeout: 15000,
        });
      }

      const parsed = JSON.parse(stdout);
      const items = Array.isArray(parsed) ? parsed : [parsed];

      for (const item of items.slice(0, this.config.maxElements)) {
        const role = this.mapWindowsRole(item.role, item);
        elements.push({
          ref: this.nextRef++,
          role,
          name: item.name || 'Unknown',
          bounds: { x: item.x, y: item.y, width: item.width, height: item.height },
          center: {
            x: item.x + item.width / 2,
            y: item.y + item.height / 2,
          },
          interactive: this.isInteractiveRole(role),
          focused: Boolean(item.focused),
          enabled: item.enabled !== false,
          visible: item.width > 0 && item.height > 0,
          controlType: typeof item.role === 'string' ? item.role : undefined,
          automationId: item.automationId || undefined,
          runtimeId: item.runtimeId || undefined,
          className: item.className || undefined,
        });
      }
    } catch (error) {
      logger.debug('Windows accessibility detection failed', { error });
      elements.push(...this.getMockElements());
    }

    return elements;
  }

  // ============================================================================
  // Element Detection - OCR Fallback
  // ============================================================================

  private async detectOCRElements(_options: SnapshotOptions): Promise<UIElement[]> {
    const elements: UIElement[] = [];

    try {
      const { ScreenshotTool } = await import('../tools/screenshot-tool.js');
      const screenshotTool = new ScreenshotTool();
      const screenshot = await screenshotTool.capture({
        fullscreen: true,
        format: 'png',
      });

      const screenshotData = screenshot.data as { path?: string } | undefined;
      if (!screenshot.success || !screenshotData?.path) {
        logger.debug('OCR detection skipped: screenshot capture failed');
        return [];
      }

      const { OCRTool } = await import('../tools/ocr-tool.js');
      const ocrTool = new OCRTool();
      const ocrResult = await ocrTool.extractText(screenshotData.path, {
        language: process.env.OCR_LANGUAGE || 'eng',
      });

      if (!ocrResult.success) {
        logger.debug('OCR detection skipped: OCR extraction failed', { error: ocrResult.error });
        return [];
      }

      const data = ocrResult.data as
        | {
            text?: string;
            blocks?: Array<{
              text?: string;
              confidence?: number;
              boundingBox?: { x: number; y: number; width: number; height: number };
            }>;
          }
        | undefined;

      // Prefer word/line-level OCR blocks when available.
      if (Array.isArray(data?.blocks) && data.blocks.length > 0) {
        for (const block of data.blocks.slice(0, this.config.maxElements)) {
          const text = block.text?.trim();
          const box = block.boundingBox;
          if (!text || !box || box.width <= 0 || box.height <= 0) {
            continue;
          }

          const role = this.mapOCRTextToRole(text, box);
          elements.push({
            ref: this.nextRef++,
            role,
            name: text,
            bounds: { x: box.x, y: box.y, width: box.width, height: box.height },
            center: {
              x: box.x + box.width / 2,
              y: box.y + box.height / 2,
            },
            interactive: this.isInteractiveRole(role),
            focused: false,
            enabled: true,
            visible: true,
            attributes: {
              source: 'ocr',
              confidence: block.confidence,
            },
          });
        }
      } else if (data?.text?.trim()) {
        // Fallback when OCR backend does not return boxes:
        // preserve at least textual affordances as lightweight references.
        const lines = data.text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, this.config.maxElements);

        let y = 20;
        for (const line of lines) {
          const role = this.mapOCRTextToRole(line, { x: 20, y, width: 240, height: 20 });
          elements.push({
            ref: this.nextRef++,
            role,
            name: line,
            bounds: { x: 20, y, width: 240, height: 20 },
            center: { x: 140, y: y + 10 },
            interactive: this.isInteractiveRole(role),
            focused: false,
            enabled: true,
            visible: true,
            attributes: { source: 'ocr-fallback' },
          });
          y += 24;
        }
      }
    } catch (error) {
      logger.debug('OCR element detection failed', { error });
      return [];
    }

    return elements;
  }

  // ============================================================================
  // Helpers
  // ============================================================================

  private filterElements(elements: UIElement[], options: SnapshotOptions): UIElement[] {
    let filtered = elements;

    if (options.interactiveOnly) {
      filtered = filtered.filter(e => e.interactive);
    }

    if (!options.includeHidden) {
      filtered = filtered.filter(e => e.visible);
    }

    if (options.roles && options.roles.length > 0) {
      filtered = filtered.filter(e => options.roles!.includes(e.role));
    }

    // Limit to max elements
    return filtered.slice(0, this.config.maxElements);
  }

  private mapRole(atspiRole: string): ElementRole {
    const roleMap: Record<string, ElementRole> = {
      'push button': 'button',
      'toggle button': 'button',
      'link': 'link',
      'text': 'text-field',
      'entry': 'text-field',
      'password text': 'text-field',
      'check box': 'checkbox',
      'radio button': 'radio',
      'combo box': 'dropdown',
      'menu': 'menu',
      'menu item': 'menu-item',
      'page tab': 'tab',
      'list item': 'list-item',
      'slider': 'slider',
      'tree': 'tree',
      'tree item': 'tree-item',
      'image': 'image',
      'label': 'text',
      'static': 'text',
      'heading': 'text',
      'panel': 'container',
      'frame': 'window',
    };

    return roleMap[atspiRole.toLowerCase()] || 'unknown';
  }

  private mapWindowsRole(
    controlType: string,
    item?: { name?: string; width?: number; height?: number; focused?: boolean }
  ): ElementRole {
    const roleMap: Record<string, ElementRole> = {
      'ControlType.Button': 'button',
      'ControlType.Hyperlink': 'link',
      'ControlType.Edit': 'text-field',
      'ControlType.CheckBox': 'checkbox',
      'ControlType.RadioButton': 'radio',
      'ControlType.ComboBox': 'dropdown',
      'ControlType.Menu': 'menu',
      'ControlType.MenuItem': 'menu-item',
      'ControlType.Tab': 'tab',
      'ControlType.TabItem': 'tab',
      'ControlType.ListItem': 'list-item',
      'ControlType.Slider': 'slider',
      'ControlType.Tree': 'tree',
      'ControlType.TreeItem': 'tree-item',
      'ControlType.Image': 'image',
      'ControlType.Text': 'text',
      'ControlType.Pane': 'container',
      'ControlType.Window': 'window',
    };

    if (controlType === 'ControlType.Pane' && item) {
      const bounds = {
        x: 0,
        y: 0,
        width: item.width ?? 0,
        height: item.height ?? 0,
      };
      if (item.focused && bounds.width >= 80 && bounds.height <= 48) {
        return 'text-field';
      }
      const inferred = this.mapOCRTextToRole(item.name ?? '', bounds);
      if (inferred !== 'text') {
        return inferred;
      }
      if ((item.name ?? '').trim()) {
        return 'text';
      }
    }

    return roleMap[controlType] || 'unknown';
  }

  private mapOCRTextToRole(
    text: string,
    bounds: { x: number; y: number; width: number; height: number }
  ): ElementRole {
    const lower = text.toLowerCase();

    if (/(https?:\/\/|www\.|\.com\b|\.io\b|\.dev\b)/.test(lower)) {
      return 'link';
    }
    if (
      /\b(ok|cancel|submit|save|continue|next|back|close|apply|search|login|sign in|sign up)\b/.test(
        lower
      )
    ) {
      return 'button';
    }
    if (/\b(remember me|accept terms|agree|enable|disable)\b/.test(lower)) {
      return 'checkbox';
    }
    if (/\b(select|choose|option|dropdown)\b/.test(lower)) {
      return 'dropdown';
    }
    if (/\b(tab|overview|details|settings)\b/.test(lower) && bounds.height <= 48) {
      return 'tab';
    }
    if (/\b(type|enter|input|search)\b/.test(lower) && bounds.width >= 120 && bounds.height <= 64) {
      return 'text-field';
    }

    return 'text';
  }

  private isInteractiveRole(role: ElementRole): boolean {
    const interactiveRoles: ElementRole[] = [
      'button',
      'link',
      'text-field',
      'checkbox',
      'radio',
      'dropdown',
      'menu-item',
      'tab',
      'list-item',
    ];
    return interactiveRoles.includes(role);
  }

  private async getScreenSize(): Promise<{ width: number; height: number }> {
    try {
      if (process.platform === 'darwin') {
        const output = execSync(
          `system_profiler SPDisplaysDataType | grep Resolution | head -1`,
          { encoding: 'utf-8' }
        );
        const match = output.match(/(\d+)\s*x\s*(\d+)/);
        if (match && match[1] !== undefined && match[2] !== undefined) {
          return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
        }
      } else if (process.platform === 'linux') {
        if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
          return { width: 1920, height: 1080 };
        }
        try {
          const output = execSync(`xdpyinfo | grep dimensions`, { encoding: 'utf-8' });
          const match = output.match(/(\d+)x(\d+)/);
          if (match && match[1] !== undefined && match[2] !== undefined) {
            return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
          }
        } catch (_error) {
          const output = execSync(`xrandr --query`, { encoding: 'utf-8' });
          const match = output.match(/current\s+(\d+)\s+x\s+(\d+)/i);
          if (match && match[1] !== undefined && match[2] !== undefined) {
            return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
          }
        }
      } else if (process.platform === 'win32') {
        const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::PrimaryScreen.Bounds | ConvertTo-Json -Compress`;
        const output = execSync(
          `powershell -NoProfile -NonInteractive -Command "${script}"`,
          { encoding: 'utf-8' }
        );
        const data = JSON.parse(output);
        return { width: data.Width, height: data.Height };
      }
    } catch (_err) {
      // Intentionally ignored: screen resolution detection is best-effort, defaults to 1920x1080
    }

    return { width: 1920, height: 1080 }; // Default fallback
  }

  private createMockElement(name: string, ref: number): UIElement {
    return {
      ref,
      role: 'button',
      name: name.trim() || `Element ${ref}`,
      bounds: { x: 100 * ref, y: 100, width: 100, height: 30 },
      center: { x: 100 * ref + 50, y: 115 },
      interactive: true,
      focused: false,
      enabled: true,
      visible: true,
    };
  }

  private getMockElements(): UIElement[] {
    // Return sample mock elements for testing
    const elements: UIElement[] = [
      {
        ref: this.nextRef++,
        role: 'button',
        name: 'OK',
        bounds: { x: 200, y: 300, width: 80, height: 30 },
        center: { x: 240, y: 315 },
        interactive: true,
        focused: false,
        enabled: true,
        visible: true,
      },
      {
        ref: this.nextRef++,
        role: 'button',
        name: 'Cancel',
        bounds: { x: 300, y: 300, width: 80, height: 30 },
        center: { x: 340, y: 315 },
        interactive: true,
        focused: false,
        enabled: true,
        visible: true,
      },
      {
        ref: this.nextRef++,
        role: 'text-field',
        name: 'Search',
        bounds: { x: 100, y: 100, width: 300, height: 30 },
        center: { x: 250, y: 115 },
        interactive: true,
        focused: true,
        enabled: true,
        visible: true,
        placeholder: 'Type to search...',
      },
      {
        ref: this.nextRef++,
        role: 'checkbox',
        name: 'Remember me',
        bounds: { x: 100, y: 150, width: 150, height: 20 },
        center: { x: 175, y: 160 },
        interactive: true,
        focused: false,
        enabled: true,
        visible: true,
        value: 'false',
      },
      {
        ref: this.nextRef++,
        role: 'link',
        name: 'Forgot password?',
        bounds: { x: 100, y: 200, width: 120, height: 20 },
        center: { x: 160, y: 210 },
        interactive: true,
        focused: false,
        enabled: true,
        visible: true,
      },
    ];
    return elements.map(element => ({ ...element, attributes: { source: 'mock' } }));
  }
}

// ============================================================================
// Singleton
// ============================================================================

let smartSnapshotInstance: SmartSnapshotManager | null = null;

export function getSmartSnapshotManager(config?: Partial<SmartSnapshotConfig>): SmartSnapshotManager {
  if (!smartSnapshotInstance) {
    smartSnapshotInstance = new SmartSnapshotManager(config);
  }
  return smartSnapshotInstance;
}

export function resetSmartSnapshotManager(): void {
  smartSnapshotInstance = null;
}

export default SmartSnapshotManager;
