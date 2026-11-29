/**
 * E9 — `.codebuddy` et les fichiers de verrouillage des dépendances regroupés dans un groupe
 * « Fichiers techniques » replié. Regroupement d'AFFICHAGE : les nœuds, les chemins transmis aux
 * gestionnaires (donc à l'IPC) et les cadenas restent ceux du service de fichiers. Un fichier
 * verrouillé par l'utilisateur n'est jamais rangé dans le groupe.
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../src/renderer/i18n/config';
import { StudioFileTree } from '../src/renderer/components/studio/StudioFileTree';
import { isTechnicalEntry, partitionTechnical, sortTree, type TreeNode } from '../src/renderer/components/studio/utils/file-tree-model';

afterEach(cleanup);

const file = (p: string): TreeNode => ({ name: p.split('/').pop() ?? p, path: p, type: 'file' });
const dir = (p: string, children: TreeNode[]): TreeNode => ({ name: p.split('/').pop() ?? p, path: p, type: 'directory', children });

const TREE: TreeNode[] = [
  dir('.codebuddy', [file('.codebuddy/studio-locks.json'), dir('.codebuddy/studio-versions.git', [file('.codebuddy/studio-versions.git/HEAD')])]),
  dir('src', [file('src/App.tsx'), file('src/package-lock.json')]),
  file('index.html'),
  file('package.json'),
  file('package-lock.json'),
  file('pnpm-lock.yaml'),
  file('Cargo.lock'),
];

describe('partitionTechnical — modèle pur', () => {
  it('racine seulement : .codebuddy et les lockfiles connus ; package.json et les fichiers imbriqués restent', () => {
    const { main, technical } = partitionTechnical(sortTree(TREE));
    expect(technical.map((n) => n.path)).toEqual(['.codebuddy', 'Cargo.lock', 'package-lock.json', 'pnpm-lock.yaml']);
    expect(main.map((n) => n.path)).toEqual(['src', 'index.html', 'package.json']);
    // Les nœuds sont ceux de l'entrée (aucune copie renommée, enfants intacts).
    const codebuddy = technical.find((n) => n.path === '.codebuddy');
    expect(codebuddy?.children?.map((c) => c.path)).toEqual(['.codebuddy/studio-versions.git', '.codebuddy/studio-locks.json']);
  });

  it('un lockfile verrouillé, ou un dossier technique qui contient un chemin verrouillé, reste dans la liste principale', () => {
    const { main, technical } = partitionTechnical(TREE, ['package-lock.json', '.codebuddy/studio-locks.json']);
    expect(main.map((n) => n.path)).toEqual(expect.arrayContaining(['package-lock.json', '.codebuddy']));
    expect(technical.map((n) => n.path).sort()).toEqual(['Cargo.lock', 'pnpm-lock.yaml']);
    // Un verrou sur un dossier parent (racine du projet entière) garde tout visible.
    expect(partitionTechnical(TREE, ['./pnpm-lock.yaml']).main.map((n) => n.path)).toContain('pnpm-lock.yaml');
  });

  it('isTechnicalEntry : un fichier nommé .codebuddy ou un dossier nommé yarn.lock ne sont pas techniques', () => {
    expect(isTechnicalEntry(file('.codebuddy'))).toBe(false);
    expect(isTechnicalEntry(dir('yarn.lock', []))).toBe(false);
    expect(isTechnicalEntry(file('YARN.LOCK'))).toBe(true);
    expect(isTechnicalEntry(file('package.json'))).toBe(false);
  });
});

describe('StudioFileTree — groupe « Fichiers techniques »', () => {
  it('replié par défaut, dépliable ; ses fichiers s’ouvrent et se verrouillent avec leur chemin exact', () => {
    const onOpen = vi.fn();
    const onToggleLock = vi.fn();
    render(<StudioFileTree tree={TREE} onOpen={onOpen} onToggleLock={onToggleLock} lockedPaths={[]} />);
    const toggle = screen.getByTestId('studio-tree-technical-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Technical files');
    expect(toggle.textContent).toContain('4');
    expect(screen.queryByText('package-lock.json')).toBeNull();
    // Les fichiers sources restent à leur place, lockfile imbriqué compris.
    expect(screen.getByText('package.json')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const group = screen.getByTestId('studio-tree-technical');
    fireEvent.click(within(group).getByText('package-lock.json'));
    expect(onOpen).toHaveBeenLastCalledWith('package-lock.json');
    fireEvent.click(within(group).getByTestId('studio-lock-toggle-pnpm-lock.yaml'));
    expect(onToggleLock).toHaveBeenLastCalledWith('pnpm-lock.yaml');
    fireEvent.click(within(group).getByText('.codebuddy'));
    fireEvent.click(within(group).getByText('studio-locks.json'));
    expect(onOpen).toHaveBeenLastCalledWith('.codebuddy/studio-locks.json');

    // Le lockfile imbriqué (src/package-lock.json) reste dans son dossier, hors du groupe.
    fireEvent.click(screen.getByText('src'));
    const nested = screen.getAllByText('package-lock.json').find((el) => !group.contains(el));
    expect(nested).toBeTruthy();
    fireEvent.click(nested!);
    expect(onOpen).toHaveBeenLastCalledWith('src/package-lock.json');
  });

  it('un fichier source protégé par un verrou utilisateur reste hors du groupe, cadenas visible', () => {
    render(<StudioFileTree tree={TREE} onOpen={() => {}} onToggleLock={() => {}} lockedPaths={['package-lock.json']} />);
    expect(screen.getByTestId('studio-locked-package-lock.json')).toBeTruthy();
    expect(screen.getByTestId('studio-tree-technical').contains(screen.getByTestId('studio-locked-package-lock.json'))).toBe(false);
    expect(screen.getByLabelText('Unlock package-lock.json')).toBeTruthy();
  });

  it('un fichier technique ouvert ailleurs (bande des changements) déplie le groupe et y est surligné', () => {
    const { rerender } = render(<StudioFileTree tree={TREE} onOpen={() => {}} />);
    expect(screen.getByTestId('studio-tree-technical-toggle').getAttribute('aria-expanded')).toBe('false');
    rerender(<StudioFileTree tree={TREE} onOpen={() => {}} activePath="pnpm-lock.yaml" />);
    expect(screen.getByTestId('studio-tree-technical-toggle').getAttribute('aria-expanded')).toBe('true');
    const row = within(screen.getByTestId('studio-tree-technical')).getByText('pnpm-lock.yaml').closest('div');
    expect(row?.className).toContain('bg-primary');
  });

  it('aucun fichier technique : pas de groupe', () => {
    render(<StudioFileTree tree={[file('index.html'), file('package.json')]} onOpen={() => {}} />);
    expect(screen.queryByTestId('studio-tree-technical')).toBeNull();
  });
});
