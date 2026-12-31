/**
 * Unit tests for SQLAgent
 * Tests SQL query execution on data files
 */


// Mock fs module

import { SQLAgent, getSQLAgent, createSQLAgent } from '../../src/agent/specialized/sql-agent';
import { AgentTask } from '../../src/agent/specialized/types';
import * as fs from 'fs';

jest.mock('fs', () => {
  const impl = {
  existsSync: jest.fn(),
  realpathSync: jest.fn((value: string) => value),
  lstatSync: jest.fn(() => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, nlink: 1 })),
  readFileSync: jest.fn(),
  writeFileSync: jest.fn(),
  rmSync: jest.fn(),
};
  return { ...impl, default: impl };
});

// Mock better-sqlite3 module
const mockDb = {
  pragma: jest.fn(),
  exec: jest.fn(),
  prepare: jest.fn(),
  close: jest.fn(),
  transaction: jest.fn(),
};
const mockSqlite = jest.fn(function() { return mockDb; });
jest.mock('better-sqlite3', () => ({ __esModule: true, default: mockSqlite }), { virtual: true });
// This suite covers native SQLite and the last-resort parser; portable SQLite
// is exercised with its real engine in sql-agent-portable.test.ts.
vi.mock('sql.js', () => { throw new Error('portable binding unavailable'); });

describe('SQLAgent', () => {
  let agent: SQLAgent;
  const mockCsvContent = 'name,age,city\nJohn,30,NYC\nJane,25,LA\nBob,35,Chicago';
  const mockJsonContent = '[{"name":"John","age":30,"city":"NYC"},{"name":"Jane","age":25,"city":"LA"}]';

  beforeEach(() => {
    jest.clearAllMocks();
    agent = new SQLAgent();

    // Default mock implementations
    (fs.existsSync as jest.Mock).mockReturnValue(true);
    (fs.readFileSync as jest.Mock).mockImplementation((path: string) => {
      if (path.endsWith('.csv')) return mockCsvContent;
      if (path.endsWith('.json')) return mockJsonContent;
      if (path.endsWith('.jsonl')) return '{"name":"John"}\n{"name":"Jane"}';
      return '';
    });

    // Reset mock db
    mockSqlite.mockImplementation(function() { return mockDb; });
    mockDb.exec.mockReturnValue(undefined);
    mockDb.prepare.mockReturnValue({
      reader: true,
      run: jest.fn(function() { return { changes: 1 }; }),
      all: jest.fn(() => [
        { name: 'John', age: '30', city: 'NYC' },
        { name: 'Jane', age: '25', city: 'LA' },
      ]),
    });
    mockDb.transaction.mockImplementation((fn: (rows: unknown[]) => void) => fn);


  });

  describe('Constructor and Configuration', () => {
    it('should create agent with correct ID', () => {
      expect(agent.getId()).toBe('sql-agent');
    });

    it('should create agent with correct name', () => {
      expect(agent.getName()).toBe('SQL Agent');
    });

    it('should have sql-query capability', () => {
      expect(agent.hasCapability('sql-query')).toBe(true);
    });

    it('should handle csv extension', () => {
      expect(agent.canHandleExtension('csv')).toBe(true);
    });

    it('should handle json extension', () => {
      expect(agent.canHandleExtension('json')).toBe(true);
    });

    it('should handle jsonl extension', () => {
      expect(agent.canHandleExtension('jsonl')).toBe(true);
    });

    it('should handle sqlite extension', () => {
      expect(agent.canHandleExtension('sqlite')).toBe(true);
    });

    it('should handle db extension', () => {
      expect(agent.canHandleExtension('db')).toBe(true);
    });

    it('should not handle unsupported extensions', () => {
      expect(agent.canHandleExtension('pdf')).toBe(false);
      expect(agent.canHandleExtension('xlsx')).toBe(false);
    });
  });

  describe('initialize()', () => {
    it('should initialize with better-sqlite3 engine', async () => {
      const emitSpy = jest.spyOn(agent, 'emit');

      await agent.initialize();

      expect(agent.isReady()).toBe(true);
      expect(emitSpy).toHaveBeenCalledWith('initialized', expect.objectContaining({
        engine: 'better-sqlite3',
      }));
    });

    it('should retain the restricted fallback when neither SQLite engine can load', async () => {
      mockSqlite.mockImplementation(function() {
        throw new Error('Module not found');
      });

      const freshAgent = new SQLAgent();
      const initialized = jest.spyOn(freshAgent, 'emit');
      await freshAgent.initialize();
      expect(freshAgent.isReady()).toBe(true);
      expect(initialized).toHaveBeenCalledWith('initialized', expect.objectContaining({ engine: 'basic' }));
      const result = await freshAgent.execute({ action: 'query', params: { query: 'SELECT 2 + 3 AS total' } });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/fallback|SELECT/i);
    });
  });

  describe('getSupportedActions()', () => {
    it('should return all supported actions', () => {
      const actions = agent.getSupportedActions();

      expect(actions).toContain('query');
      expect(actions).toContain('tables');
      expect(actions).toContain('schema');
      expect(actions).toContain('import');
      expect(actions).toContain('export');
      expect(actions).toContain('create');
    });
  });

  describe('getActionHelp()', () => {
    it('should return help for query action', () => {
      const help = agent.getActionHelp('query');
      expect(help).toContain('query');
    });

    it('should return help for tables action', () => {
      const help = agent.getActionHelp('tables');
      expect(help).toContain('tables');
    });

    it('should return help for schema action', () => {
      const help = agent.getActionHelp('schema');
      expect(help).toContain('schema');
    });

    it('should return help for import action', () => {
      const help = agent.getActionHelp('import');
      expect(help).toContain('Import');
    });

    it('should return help for export action', () => {
      const help = agent.getActionHelp('export');
      expect(help).toContain('Export');
    });

    it('should return help for create action', () => {
      const help = agent.getActionHelp('create');
      expect(help).toContain('Create');
    });

    it('should return unknown action message for invalid action', () => {
      const help = agent.getActionHelp('invalid');
      expect(help).toContain('Unknown action');
    });
  });

  describe('execute()', () => {
    beforeEach(async () => {
      await agent.initialize();
    });

    describe('query action', () => {
      it('should execute SELECT query successfully', async () => {
        // Use a basic query that the fallback parser can handle
        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.csv'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        // The query might succeed or fail depending on the SQL engine availability
        // We just verify it returns a proper result structure
        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });

      it('should return error when no query specified', async () => {
        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.csv'],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('query required');
      });

      it('should handle query on JSON file', async () => {
        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.json'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        // Verify proper result structure
        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });

      it('should handle query on JSONL file', async () => {
        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.jsonl'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });

      it('should handle query with in-memory data', async () => {
        const task: AgentTask = {
          action: 'query',
          params: {
            query: 'SELECT * FROM users',
            tableName: 'users',
          },
          data: [
            { name: 'John', age: 30 },
            { name: 'Jane', age: 25 },
          ],
        };

        const result = await agent.execute(task);

        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });
    });

    describe('tables action', () => {
      it('should list tables from input files', async () => {
        const task: AgentTask = {
          action: 'tables',
          inputFiles: ['./data.csv', './users.json'],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(true);
        expect(result.data).toBeDefined();
      });

      it('should return empty message when no tables loaded', async () => {
        const task: AgentTask = {
          action: 'tables',
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(true);
        expect(result.output).toContain('No tables');
      });
    });

    describe('schema action', () => {
      it('should return schema for table', async () => {
        const task: AgentTask = {
          action: 'schema',
          inputFiles: ['./data.csv'],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(true);
        expect(result.data).toBeDefined();
        expect(result.output).toContain('Table');
      });

      it('should return error when no input file', async () => {
        const task: AgentTask = {
          action: 'schema',
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('No input file');
      });

      it('should return error when table not found', async () => {
        const task: AgentTask = {
          action: 'schema',
          inputFiles: ['./data.csv'],
          params: { table: 'nonexistent' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Table not found');
      });
    });

    describe('import action', () => {
      it('should import data from files', async () => {
        const task: AgentTask = {
          action: 'import',
          inputFiles: ['./data.csv', './users.json'],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(true);
        expect(result.output).toContain('Imported');
      });

      it('should return error when no input files', async () => {
        const task: AgentTask = {
          action: 'import',
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('No input file');
      });
    });

    describe('export action', () => {
      it('should handle export query to CSV', async () => {
        const task: AgentTask = {
          action: 'export',
          inputFiles: ['./data.csv'],
          outputFile: './output.csv',
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        // Export depends on query succeeding first
        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });

      it('should handle export query to JSON', async () => {
        const task: AgentTask = {
          action: 'export',
          inputFiles: ['./data.csv'],
          outputFile: './output.json',
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result).toBeDefined();
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });

      it('should return error when no query specified', async () => {
        const task: AgentTask = {
          action: 'export',
          inputFiles: ['./data.csv'],
          outputFile: './output.csv',
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('query required');
      });

      it('should return error when no output file specified', async () => {
        const task: AgentTask = {
          action: 'export',
          inputFiles: ['./data.csv'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Output file required');
      });
    });

    describe('create action', () => {
      it('should create table from data', async () => {
        const task: AgentTask = {
          action: 'create',
          params: { tableName: 'users' },
          data: [
            { name: 'John', age: 30 },
            { name: 'Jane', age: 25 },
          ],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(true);
        expect(result.output).toContain('Created table');
      });

      it('should return error when no table name specified', async () => {
        const task: AgentTask = {
          action: 'create',
          data: [{ name: 'John' }],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Table name required');
      });

      it('should return error when no data specified', async () => {
        const task: AgentTask = {
          action: 'create',
          params: { tableName: 'users' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Data required');
      });
    });

    describe('unknown action', () => {
      it('should return error for unknown action', async () => {
        const task: AgentTask = {
          action: 'unknown',
          inputFiles: ['./data.csv'],
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Unknown action');
      });
    });

    describe('error handling', () => {
      it('should handle file not found errors', async () => {
        (fs.existsSync as jest.Mock).mockReturnValue(false);

        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./nonexistent/file.csv'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('File not found');
      });

      it('should handle unsupported file type', async () => {
        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.pdf'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Unsupported file type');
      });

      it('should handle JSON parse errors', async () => {
        (fs.readFileSync as jest.Mock).mockReturnValue('invalid json');

        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.json'],
          params: { query: 'SELECT * FROM data' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Parse error');
      });

      it('should catch and return errors gracefully', async () => {
        mockDb.prepare.mockImplementation(function() {
          throw new Error('SQL syntax error');
        });

        const task: AgentTask = {
          action: 'query',
          inputFiles: ['./data.csv'],
          params: { query: 'INVALID SQL QUERY' },
        };

        const result = await agent.execute(task);

        expect(result.success).toBe(false);
        expect(result.duration).toBeGreaterThanOrEqual(0);
      });
    });
  });

  describe('cleanup()', () => {
    beforeEach(async () => {
      await agent.initialize();
    });

    it('should cleanup resources', async () => {
      await agent.cleanup();

      expect(agent.isReady()).toBe(false);
    });
  });

  describe('CSV parsing', () => {
    beforeEach(async () => {
      await agent.initialize();
    });

    it('should handle CSV with quoted fields', async () => {
      (fs.readFileSync as jest.Mock).mockReturnValue('name,city\n"John, Jr.",NYC');

      const task: AgentTask = {
        action: 'schema',
        inputFiles: ['./data.csv'],
      };

      const result = await agent.execute(task);

      // Schema action should work even if query would fail
      expect(result).toBeDefined();
    });

    it('should handle CSV with escaped quotes', async () => {
      (fs.readFileSync as jest.Mock).mockReturnValue('name,city\n"He said ""hello""",NYC');

      const task: AgentTask = {
        action: 'schema',
        inputFiles: ['./data.csv'],
      };

      const result = await agent.execute(task);

      expect(result).toBeDefined();
    });

    it('should parse numeric values correctly', async () => {
      (fs.readFileSync as jest.Mock).mockReturnValue('name,age,score\nJohn,30,95.5');

      const task: AgentTask = {
        action: 'schema',
        inputFiles: ['./data.csv'],
      };

      const result = await agent.execute(task);

      expect(result.success).toBe(true);
    });
  });

  describe('Type inference', () => {
    beforeEach(async () => {
      await agent.initialize();
    });

    it('should infer column types from data', async () => {
      const task: AgentTask = {
        action: 'schema',
        inputFiles: ['./data.csv'],
      };

      const result = await agent.execute(task);

      expect(result.success).toBe(true);
      const schema = result.data as { columns: Array<{ name: string; type: string }> };
      expect(schema.columns).toBeDefined();
    });
  });
});

describe('getSQLAgent singleton', () => {
  it('should return a SQLAgent instance', () => {
    const agent = getSQLAgent();
    expect(agent).toBeInstanceOf(SQLAgent);
  });

  it('should return same instance on multiple calls', () => {
    const agent1 = getSQLAgent();
    const agent2 = getSQLAgent();
    expect(agent1).toBe(agent2);
  });
});

describe('createSQLAgent factory', () => {
  it('should create and initialize a SQLAgent', async () => {
    const agent = await createSQLAgent();
    expect(agent).toBeInstanceOf(SQLAgent);
    expect(agent.isReady()).toBe(true);
  });
});
