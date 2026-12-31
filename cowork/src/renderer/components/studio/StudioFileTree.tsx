import {
  ChevronRight,
  File,
  FileArchive,
  FileCode,
  FileJson,
  FileText,
  Folder,
  FolderCog,
  FolderOpen,
  Image,
  Lock,
  LockOpen,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import type { MouseEvent } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fileIconName, partitionTechnical, sortTree, type TreeNode } from './utils/file-tree-model.js';
import { isPathLocked } from './iteration-prompt.js';

export interface StudioFileTreeProps {
  tree: TreeNode[];
  activePath?: string;
  onOpen: (path: string) => void;
  onCreate?: (parentPath: string) => void;
  onRename?: (path: string) => void;
  onDelete?: (path: string) => void;
  /** Fichiers/dossiers verrouillés : l'agent ne peut pas les modifier (annulé en fin de tour). */
  lockedPaths?: readonly string[];
  onToggleLock?: (path: string) => void;
}

interface TreeRowProps extends Omit<StudioFileTreeProps, 'tree'> {
  node: TreeNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (path: string) => void;
}

function FileIcon({ node, expanded }: { node: TreeNode; expanded: boolean }) {
  if (node.type === 'directory') {
    const Icon = expanded ? FolderOpen : Folder;
    return <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  }

  const icon = fileIconName(node.path);
  if (icon === 'code') return <FileCode className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  if (icon === 'json') return <FileJson className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  if (icon === 'text') return <FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  if (icon === 'archive') return <FileArchive className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  if (icon === 'image') return <Image className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
  return <File className="h-4 w-4 text-muted-foreground" aria-hidden="true" />;
}

function TreeRow({
  node,
  depth,
  expanded,
  activePath,
  onOpen,
  onCreate,
  onRename,
  onDelete,
  onToggle,
  lockedPaths,
  onToggleLock,
}: TreeRowProps) {
  const { t } = useTranslation();
  const isDirectory = node.type === 'directory';
  const locked = lockedPaths ? isPathLocked(node.path, lockedPaths) : false;
  const directlyLocked = lockedPaths ? lockedPaths.includes(node.path) : false;
  const isExpanded = expanded.has(node.path);
  const isActive = activePath === node.path;

  const handleMainClick = () => {
    if (isDirectory) {
      onToggle(node.path);
      return;
    }
    onOpen(node.path);
  };

  const stop = (event: MouseEvent<HTMLButtonElement>) => event.stopPropagation();

  return (
    <li>
      <div
        className={`group flex h-8 items-center gap-1 px-2 text-xs ${isActive ? 'bg-primary text-primary-foreground' : 'text-foreground hover:bg-muted'}`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        <button
          type="button"
          onClick={handleMainClick}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
          aria-expanded={isDirectory ? isExpanded : undefined}
        >
          {isDirectory ? (
            <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${isExpanded ? 'rotate-90' : ''}`} aria-hidden="true" />
          ) : (
            <span className="h-3 w-3 shrink-0" />
          )}
          <FileIcon node={node} expanded={isExpanded} />
          <span className="truncate">{node.name}</span>
          {locked ? (
            <Lock className="h-3 w-3 shrink-0 text-amber-500" aria-label={t('studio.fileTree.locked', 'Locked')} data-testid={`studio-locked-${node.path}`} />
          ) : null}
        </button>
        <div className="flex shrink-0 items-center opacity-0 group-hover:opacity-100">
          {onToggleLock && (!locked || directlyLocked) && (
            <button
              type="button"
              onClick={(event) => {
                stop(event);
                onToggleLock(node.path);
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
              title={directlyLocked ? t('studio.fileTree.unlock', 'Unlock') : t('studio.fileTree.lockTitle', 'Lock (the AI will no longer be able to modify it)')}
              aria-label={
                directlyLocked
                  ? t('studio.fileTree.unlockItem', { name: node.name, defaultValue: 'Unlock {{name}}' })
                  : t('studio.fileTree.lockItem', { name: node.name, defaultValue: 'Lock {{name}}' })
              }
              data-testid={`studio-lock-toggle-${node.path}`}
            >
              {directlyLocked ? <LockOpen className="h-3.5 w-3.5" aria-hidden="true" /> : <Lock className="h-3.5 w-3.5" aria-hidden="true" />}
            </button>
          )}
          {isDirectory && onCreate && (
            <button
              type="button"
              onClick={(event) => {
                stop(event);
                onCreate(node.path);
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
              title={t('studio.fileTree.create', 'Create')}
              aria-label={t('studio.fileTree.createIn', { name: node.name, defaultValue: 'Create in {{name}}' })}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          {onRename && (
            <button
              type="button"
              onClick={(event) => {
                stop(event);
                onRename(node.path);
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
              title={t('studio.fileTree.rename', 'Rename')}
              aria-label={t('studio.fileTree.renameItem', { name: node.name, defaultValue: 'Rename {{name}}' })}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              onClick={(event) => {
                stop(event);
                onDelete(node.path);
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
              title={t('studio.fileTree.delete', 'Delete')}
              aria-label={t('studio.fileTree.deleteItem', { name: node.name, defaultValue: 'Delete {{name}}' })}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {isDirectory && isExpanded && node.children && (
        <ul>
          {node.children.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              activePath={activePath}
              onOpen={onOpen}
              onCreate={onCreate}
              onRename={onRename}
              onDelete={onDelete}
              onToggle={onToggle}
              lockedPaths={lockedPaths}
              onToggleLock={onToggleLock}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function StudioFileTree({ tree, activePath, onOpen, onCreate, onRename, onDelete, lockedPaths, onToggleLock }: StudioFileTreeProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const sortedTree = useMemo(() => sortTree(tree), [tree]);
  // `.codebuddy` et fichiers de verrouillage des dépendances : regroupés et repliés à l'affichage
  // seulement (le service de fichiers liste tout, les chemins restent exacts).
  const { main, technical } = useMemo(() => partitionTechnical(sortedTree, lockedPaths ?? []), [sortedTree, lockedPaths]);
  const [technicalOpen, setTechnicalOpen] = useState(false);
  // Un fichier technique ouvert ailleurs (bande des changements, onglet) déplie son groupe.
  const activeInTechnical = Boolean(
    activePath && technical.some((node) => activePath === node.path || activePath.startsWith(`${node.path}/`)),
  );
  useEffect(() => {
    if (activeInTechnical) setTechnicalOpen(true);
  }, [activeInTechnical]);

  const handleToggle = useCallback((path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const row = (node: TreeNode, depth: number) => (
    <TreeRow
      key={node.path}
      node={node}
      depth={depth}
      expanded={expanded}
      activePath={activePath}
      onOpen={onOpen}
      onCreate={onCreate}
      onRename={onRename}
      onDelete={onDelete}
      onToggle={handleToggle}
      lockedPaths={lockedPaths}
      onToggleLock={onToggleLock}
    />
  );

  return (
    <nav className="flex h-full min-h-0 flex-col border border-border bg-surface" aria-label={t('studio.fileTree.navLabel', 'Project files')}>
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-muted px-3">
        <span className="text-xs font-medium text-muted-foreground">{t('studio.fileTree.title', 'Files')}</span>
        {onCreate && (
          <button
            type="button"
            onClick={() => onCreate('')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-background hover:text-foreground"
            title={t('studio.fileTree.create', 'Create')}
            aria-label={t('studio.fileTree.createFile', 'Create a file')}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {sortedTree.length > 0 ? (
          <ul>
            {main.map((node) => row(node, 0))}
            {technical.length > 0 ? (
              <li data-testid="studio-tree-technical">
                <button
                  type="button"
                  onClick={() => setTechnicalOpen((open) => !open)}
                  aria-expanded={technicalOpen}
                  title={t('studio.fileTree.technicalTitle', 'The .codebuddy folder and dependency lock files, folded here (they stay on disk)')}
                  className="flex h-8 w-full items-center gap-1 px-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                  data-testid="studio-tree-technical-toggle"
                >
                  <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${technicalOpen ? 'rotate-90' : ''}`} aria-hidden="true" />
                  <FolderCog className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('studio.fileTree.technical', 'Technical files')}</span>
                  <span className="ml-auto shrink-0 tabular-nums">{technical.length}</span>
                </button>
                {technicalOpen ? <ul>{technical.map((node) => row(node, 1))}</ul> : null}
              </li>
            ) : null}
          </ul>
        ) : (
          <div className="p-3 text-xs text-muted-foreground">{t('studio.fileTree.empty', 'No files.')}</div>
        )}
      </div>
    </nav>
  );
}
