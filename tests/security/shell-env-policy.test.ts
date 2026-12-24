import { expect, it } from 'vitest';
import { ShellEnvPolicy } from '../../src/security/shell-env-policy.js';

it('omits Kubernetes and Docker config from the default subprocess environment', () => {
  const source = {
    KUBECONFIG: 'fixture-kubeconfig.yaml',
    KUBE_CONFIG_DEV: 'fixture-kube-dev',
    kube_config_staging: 'fixture-kube-staging',
    DOCKER_CONFIG: 'fixture-docker-config',
    PATH: 'fixture-bin',
  };

  expect(new ShellEnvPolicy().buildEnv(source)).toEqual({ PATH: source.PATH });
});
