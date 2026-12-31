/**
 * Chasse aux bogues 2026-11-09 — zone outils-racine-k-z.
 *
 * createTodoList met à jour une tâche dont l'id existe déjà (« update if ID
 * exists »), mais la limite de 100 est testée avec this.todos.length +
 * todos.length : renvoyer la liste complète avec des statuts mis à jour compte
 * chaque tâche deux fois. Ce test affirme le comportement correct.
 */
import { describe, expect, it } from 'vitest';
import { TodoTool, type TodoItem } from '../../src/tools/todo-tool.js';

function makeTodos(count: number, status: TodoItem['status']): TodoItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i}`,
    content: `Tâche ${i}`,
    status,
    priority: 'medium' as const,
  }));
}

describe('TodoTool.createTodoList — la limite ne compte que les ajouts réels', () => {
  it('accepte de renvoyer 60 tâches existantes avec leur statut mis à jour', async () => {
    const tool = new TodoTool();

    const first = await tool.createTodoList(makeTodos(60, 'pending'));
    expect(first.success).toBe(true);

    const resend = await tool.createTodoList(makeTodos(60, 'completed'));
    expect(resend.error).toBeUndefined();
    expect(resend.success).toBe(true);

    const stats = tool.getStats();
    expect(stats.total).toBe(60);
    expect(stats.completed).toBe(60);
  });
});
